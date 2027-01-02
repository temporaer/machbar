import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { and, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type {
  ContextAvailability,
  HomeAssistantContextSnapshot,
  HomeAssistantIntegrationStatus,
  HomeAssistantPairingCode,
  HomeAssistantPairingResponse,
  PhysicalContext,
  Task,
} from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { createAgendaSelection } from "../domain/agendaSelection.js";
import { Graph } from "../domain/graph.js";
import { householdToday, householdTimezone } from "../domain/householdCalendar.js";
import { AppError } from "../errors.js";
import { enqueueNotification } from "../notifications/outbox.js";

export const HOME_ASSISTANT_PROTOCOL_VERSION = 4 as const;
const PREVIOUS_HOME_ASSISTANT_PROTOCOL_VERSION = 3 as const;
export const HOME_ASSISTANT_STALE_MS = 30 * 60 * 1_000;
export const CONTEXT_OPPORTUNITY_TTL_MS = 5 * 60 * 1_000;
const HOME_ASSISTANT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
const PAIRING_TTL_MS = 10 * 60 * 1_000;
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function nowIso(): string {
  return new Date().toISOString();
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function equalHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function pairingCode(): string {
  const characters = Array.from(
    { length: 8 },
    () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)],
  ).join("");
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}

function normalizePairingCode(code: string): string {
  return code.trim().toUpperCase();
}

function assertProtocolVersion(
  version: number,
): asserts version is 3 | typeof HOME_ASSISTANT_PROTOCOL_VERSION {
  if (
    version !== HOME_ASSISTANT_PROTOCOL_VERSION &&
    version !== PREVIOUS_HOME_ASSISTANT_PROTOCOL_VERSION
  ) {
    throw AppError.badRequest(
      "unsupported_protocol_version",
      "The Home Assistant protocol version is not supported.",
      {
        received: version,
        supported: HOME_ASSISTANT_PROTOCOL_VERSION,
      },
    );
  }
}

export function createHomeAssistantPairingCode(
  db: Db,
  createdByMemberId: number | null,
): HomeAssistantPairingCode {
  const code = pairingCode();
  const createdAt = Date.now();
  const expiresAt = new Date(createdAt + PAIRING_TTL_MS).toISOString();
  db.insert(schema.homeAssistantPairingCodes)
    .values({
      codeHash: hashSecret(normalizePairingCode(code)),
      expiresAt,
      createdByMemberId,
      createdAt: new Date(createdAt).toISOString(),
    })
    .run();
  return { code, expiresAt };
}

export function pairHomeAssistant(
  db: Db,
  code: string,
  protocolVersion: number,
): HomeAssistantPairingResponse {
  assertProtocolVersion(protocolVersion);
  const suppliedHash = hashSecret(normalizePairingCode(code));
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(schema.homeAssistantPairingCodes)
      .all()
      .find((candidate) => equalHash(candidate.codeHash, suppliedHash));
    if (!row) {
      throw AppError.unauthorized(
        "pairing_code_invalid",
        "The Home Assistant pairing code is invalid.",
      );
    }
    if (row.consumedAt !== null) {
      throw AppError.unauthorized(
        "pairing_code_used",
        "The Home Assistant pairing code has already been used.",
      );
    }
    const now = nowIso();
    if (row.expiresAt <= now) {
      throw AppError.unauthorized(
        "pairing_code_expired",
        "The Home Assistant pairing code has expired.",
      );
    }

    const token = `mbha_${randomBytes(32).toString("base64url")}`;
    const instanceId = randomBytes(16).toString("hex");
    tx.update(schema.homeAssistantPairingCodes)
      .set({ consumedAt: now })
      .where(eq(schema.homeAssistantPairingCodes.codeHash, row.codeHash))
      .run();
    tx.update(schema.homeAssistantIntegrations)
      .set({ revokedAt: now })
      .where(isNull(schema.homeAssistantIntegrations.revokedAt))
      .run();
    tx.insert(schema.homeAssistantIntegrations)
      .values({
        instanceId,
        tokenHash: hashSecret(token),
        protocolVersion,
        connectedAt: now,
      })
      .run();
    reconcileContextNotificationOpportunities(tx as unknown as Db, new Date(now));
    return {
      token,
      instanceId,
      protocolVersion,
    };
  });
}

export function authenticateHomeAssistant(
  db: Db,
  authorization: string | undefined,
): typeof schema.homeAssistantIntegrations.$inferSelect {
  const prefix = "Bearer ";
  if (!authorization?.startsWith(prefix)) {
    throw AppError.unauthorized(
      "integration_authentication_required",
      "A Home Assistant integration token is required.",
    );
  }
  const suppliedHash = hashSecret(authorization.slice(prefix.length));
  const integration = db
    .select()
    .from(schema.homeAssistantIntegrations)
    .where(isNull(schema.homeAssistantIntegrations.revokedAt))
    .all()
    .find((candidate) => equalHash(candidate.tokenHash, suppliedHash));
  if (!integration) {
    throw AppError.unauthorized(
      "integration_token_revoked",
      "The Home Assistant integration token is invalid or revoked.",
    );
  }
  return integration;
}

export function revokeHomeAssistant(db: Db): void {
  db.transaction((tx) => {
    const now = new Date();
    tx.update(schema.homeAssistantIntegrations)
      .set({ revokedAt: now.toISOString() })
      .where(isNull(schema.homeAssistantIntegrations.revokedAt))
      .run();
    reconcileContextNotificationOpportunities(tx as unknown as Db, now);
  });
}

type HomeAssistantSnapshotInput = Omit<
  HomeAssistantContextSnapshot,
  | "protocolVersion"
  | "contexts"
  | "booleanContexts"
  | "allowTransitionNotifications"
> & {
  protocolVersion: 3 | 4;
  allowTransitionNotifications?: boolean;
  contexts: Array<{
    externalId: string;
    name: string;
    notifyOnAvailable?: boolean;
  }>;
  booleanContexts?: HomeAssistantContextSnapshot["booleanContexts"];
};

export function applyHomeAssistantSnapshot(
  db: Db,
  integrationId: number,
  snapshot: HomeAssistantSnapshotInput,
): boolean {
  assertProtocolVersion(snapshot.protocolVersion);
  return db.transaction((tx): boolean => {
    const integration = tx
      .select()
      .from(schema.homeAssistantIntegrations)
      .where(
        and(
          eq(schema.homeAssistantIntegrations.id, integrationId),
          isNull(schema.homeAssistantIntegrations.revokedAt),
        ),
      )
      .get();
    if (!integration) {
      throw AppError.unauthorized(
        "integration_token_revoked",
        "The Home Assistant integration token has been revoked.",
      );
    }

    const txDb = tx as unknown as Db;
    const now = new Date();
    const observedAt = new Date(snapshot.observedAt).getTime();
    const previousObservedAt = integration.capabilitiesJson
      ? (JSON.parse(integration.capabilitiesJson) as { snapshotObservedAt?: string }).snapshotObservedAt
      : undefined;
    if (
      previousObservedAt !== undefined &&
      observedAt <= new Date(previousObservedAt).getTime()
    ) {
      return false;
    }
    if (!isFresh(snapshot.observedAt, now)) {
      throw AppError.badRequest(
        "snapshot_observation_out_of_window",
        "The Home Assistant snapshot observation is outside the accepted time window.",
      );
    }
    const priorContexts = tx
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.source, "home_assistant"))
      .all();
    const priorContextsByExternalId = new Map(
      priorContexts.map((context) => [context.externalId, context]),
    );
    if (
      previousObservedAt !== undefined && snapshot.booleanContexts?.some((context) => {
        const previous = priorContextsByExternalId.get(`ha-boolean:${context.registrationId}`);
        if (!previous || !isFresh(previous.observedAt, now)) return false;
        const previousTime = new Date(previous.observedAt!).getTime();
        const incomingTime = new Date(context.observedAt).getTime();
        return incomingTime < previousTime ||
          (incomingTime === previousTime && context.state !== previous.state);
      })
    ) {
      return false;
    }
    const priorPeople = tx
      .select()
      .from(schema.homeAssistantPeople)
      .where(eq(schema.homeAssistantPeople.integrationId, integrationId))
      .all();
    const priorPeopleByExternalId = new Map(
      priorPeople.map((person) => [person.externalId, person]),
    );
    const priorPersonContexts =
      priorPeople.length === 0
        ? []
        : tx
            .select()
            .from(schema.homeAssistantPersonContexts)
            .where(
              inArray(
                schema.homeAssistantPersonContexts.personId,
                priorPeople.map((person) => person.id),
              ),
            )
            .all();
    const previousContextIdsByPerson = new Map(
      priorPeople.map((person) => [
        person.externalId,
        new Set(
          priorPersonContexts
            .filter((row) => row.personId === person.id)
            .map((row) => row.contextId),
        ),
      ]),
    );
    const entryPairs = new Map<string, { contextId: number; memberId: number }>();
    const addEntryPair = (contextId: number, memberId: number) => {
      entryPairs.set(`${contextId}:${memberId}`, { contextId, memberId });
    };
    const previousSnapshotFresh =
      (snapshot.protocolVersion === PREVIOUS_HOME_ASSISTANT_PROTOCOL_VERSION ||
        snapshot.allowTransitionNotifications === true) &&
      isFresh(integration.lastUpdateAt, now) &&
      integration.connectedAt <= snapshot.observedAt;

    if (previousSnapshotFresh) {
      for (const context of snapshot.contexts) {
        const previous = priorContextsByExternalId.get(context.externalId);
        if (
          !previous ||
          !previous.active ||
          previous.kind !== "zone" ||
          !previous.notifyOnAvailable ||
          context.notifyOnAvailable === false ||
          context.externalId === "zone.home"
        ) {
          continue;
        }
        for (const person of snapshot.people) {
          const previousPerson = priorPeopleByExternalId.get(person.externalId);
          const previousContextIds = previousContextIdsByPerson.get(person.externalId);
          const mapping = tx
            .select()
            .from(schema.homeAssistantMemberMappings)
            .where(eq(schema.homeAssistantMemberMappings.externalPersonId, person.externalId))
            .get();
          if (
            person.state !== "known" ||
            previousPerson?.state !== "known" ||
            previousPerson.observedAt < integration.connectedAt ||
            !isFresh(previousPerson.observedAt, now) ||
            !previousContextIds ||
            previousContextIds.has(previous.id) ||
            !person.contexts.includes(context.externalId) ||
            !mapping
          ) {
            continue;
          }
          addEntryPair(previous.id, mapping.memberId);
        }
      }

      for (const context of snapshot.booleanContexts ?? []) {
        const previous = priorContextsByExternalId.get(
          `ha-boolean:${context.registrationId}`,
        );
        if (
          !previous ||
          !previous.active ||
          previous.kind !== "boolean" ||
          previous.state !== "off" ||
          previous.observedAt === null ||
          previous.observedAt < integration.connectedAt ||
          !isFresh(previous.observedAt, now) ||
          !previous.notifyOnAvailable ||
          context.state !== "on" ||
          !context.active ||
          !context.notifyOnAvailable ||
          previous.name !== context.name ||
          previous.applicability !== context.applicability ||
          previous.personExternalId !== context.personExternalId
        ) {
          continue;
        }
        const memberIds =
          context.applicability === "household"
            ? tx.select({ id: schema.members.id }).from(schema.members).all().map(({ id }) => id)
            : tx
                .select({ memberId: schema.homeAssistantMemberMappings.memberId })
                .from(schema.homeAssistantMemberMappings)
                .where(
                  eq(
                    schema.homeAssistantMemberMappings.externalPersonId,
                    context.personExternalId!,
                  ),
                )
                .all()
                .map(({ memberId }) => memberId);
        for (const memberId of memberIds) addEntryPair(previous.id, memberId);
      }
    }

    const priorUnavailableByTaskMember = new Set<string>();
    if (entryPairs.size > 0) {
      const priorGraph = Graph.load(txDb);
      for (const { contextId, memberId } of entryPairs.values()) {
        for (const task of priorGraph.tasksById.values()) {
          if (
            task.effectiveContexts.some((context) => context.id === contextId) &&
            contextAvailabilityForMember(
              txDb,
              task.effectiveContexts,
              memberId,
              now,
            ).status === "unavailable"
          ) {
            priorUnavailableByTaskMember.add(`${task.id}:${memberId}`);
          }
        }
      }
    }

    tx.update(schema.physicalContexts)
      .set({ active: false, state: "unknown", updatedAt: snapshot.observedAt })
      .where(
        and(
          eq(schema.physicalContexts.source, "home_assistant"),
          eq(schema.physicalContexts.kind, "zone"),
        ),
      )
      .run();
    for (const context of snapshot.contexts) {
      const previous = priorContextsByExternalId.get(context.externalId);
      const notifyOnAvailable =
        context.notifyOnAvailable ??
        previous?.notifyOnAvailable ??
        context.externalId !== "zone.home";
      tx.insert(schema.physicalContexts)
        .values({
          source: "home_assistant",
          externalId: context.externalId,
          name: context.name,
          active: true,
          kind: "zone",
          applicability: "person",
          personExternalId: null,
          notifyOnAvailable,
          state: "unknown",
          observedAt: null,
          updatedAt: snapshot.observedAt,
        })
        .onConflictDoUpdate({
          target: [
            schema.physicalContexts.source,
            schema.physicalContexts.externalId,
          ],
          set: {
            name: context.name,
            active: true,
            kind: "zone",
            applicability: "person",
            personExternalId: null,
            notifyOnAvailable,
            state: "unknown",
            observedAt: null,
            updatedAt: snapshot.observedAt,
          },
        })
        .run();
    }

    if (priorPeople.length > 0) {
      tx.delete(schema.homeAssistantPersonContexts)
        .where(
          inArray(
            schema.homeAssistantPersonContexts.personId,
            priorPeople.map((person) => person.id),
          ),
        )
        .run();
      for (const person of priorPeople) {
        tx.update(schema.homeAssistantPeople)
          .set({ state: "unknown", observedAt: snapshot.observedAt })
          .where(eq(schema.homeAssistantPeople.id, person.id))
          .run();
      }
    }

    const contextsByExternalId = new Map(
      tx
        .select()
        .from(schema.physicalContexts)
        .where(eq(schema.physicalContexts.source, "home_assistant"))
        .all()
        .map((context) => [context.externalId, context]),
    );
    for (const person of snapshot.people) {
      tx.insert(schema.homeAssistantPeople)
        .values({
          integrationId,
          externalId: person.externalId,
          name: person.name,
          state: person.state,
          observedAt: snapshot.observedAt,
        })
        .onConflictDoUpdate({
          target: [
            schema.homeAssistantPeople.integrationId,
            schema.homeAssistantPeople.externalId,
          ],
          set: {
            name: person.name,
            state: person.state,
            observedAt: snapshot.observedAt,
          },
        })
        .run();
      const stored = tx
        .select()
        .from(schema.homeAssistantPeople)
        .where(
          and(
            eq(schema.homeAssistantPeople.integrationId, integrationId),
            eq(schema.homeAssistantPeople.externalId, person.externalId),
          ),
        )
        .get()!;
      if (person.state === "known") {
        for (const externalId of new Set(person.contexts)) {
          const context = contextsByExternalId.get(externalId);
          if (context?.active && context.kind === "zone") {
            tx.insert(schema.homeAssistantPersonContexts)
              .values({ personId: stored.id, contextId: context.id })
              .onConflictDoNothing()
              .run();
          }
        }
      }
    }

    if (snapshot.protocolVersion === HOME_ASSISTANT_PROTOCOL_VERSION) {
      tx.update(schema.physicalContexts)
        .set({
          active: false,
          state: "unknown",
          observedAt: null,
          updatedAt: snapshot.observedAt,
        })
        .where(
          and(
            eq(schema.physicalContexts.source, "home_assistant"),
            eq(schema.physicalContexts.kind, "boolean"),
          ),
        )
        .run();
      for (const context of snapshot.booleanContexts ?? []) {
        const externalId = `ha-boolean:${context.registrationId}`;
        tx.insert(schema.physicalContexts)
          .values({
            source: "home_assistant",
            externalId,
            name: context.name,
            active: context.active,
            kind: "boolean",
            applicability: context.applicability,
            personExternalId: context.personExternalId,
            notifyOnAvailable: context.notifyOnAvailable,
            state: context.active ? context.state : "unknown",
            observedAt: context.active ? context.observedAt : null,
            updatedAt: snapshot.observedAt,
          })
          .onConflictDoUpdate({
            target: [
              schema.physicalContexts.source,
              schema.physicalContexts.externalId,
            ],
            set: {
              name: context.name,
              active: context.active,
              kind: "boolean",
              applicability: context.applicability,
              personExternalId: context.personExternalId,
              notifyOnAvailable: context.notifyOnAvailable,
              state: context.active ? context.state : "unknown",
              observedAt: context.active ? context.observedAt : null,
              updatedAt: snapshot.observedAt,
            },
          })
          .run();
      }
    }

    tx.update(schema.homeAssistantIntegrations)
      .set({
        lastUpdateAt: nowIso(),
        protocolVersion: snapshot.protocolVersion,
        capabilitiesJson: JSON.stringify({ ...snapshot.intake, snapshotObservedAt: snapshot.observedAt }),
      })
      .where(eq(schema.homeAssistantIntegrations.id, integrationId))
      .run();

    reconcileContextNotificationOpportunities(txDb, now);

    if (entryPairs.size > 0) {
      const timezone = householdTimezone(txDb);
      const executionDate = householdToday(txDb, now);
      const nowInstant = now.toISOString();
      const graphs = new Map<number, Graph>();
      const selections = new Map<
        number,
        {
          household: ReturnType<typeof createAgendaSelection>;
          work: ReturnType<typeof createAgendaSelection>;
        }
      >();
      for (const memberId of new Set(
        [...entryPairs.values()].map(({ memberId }) => memberId),
      )) {
        const graph = Graph.load(txDb, executionDate, memberId, nowInstant);
        const selectionOptions = {
          now: nowInstant,
          executionDate,
          householdTimezone: timezone,
          memberId,
          contextAvailability: (task: Task) =>
            contextAvailabilityForMember(
              txDb,
              task.effectiveContexts,
              memberId,
              now,
            ),
        };
        graphs.set(memberId, graph);
        selections.set(memberId, {
          household: createAgendaSelection(graph, {
            ...selectionOptions,
            scope: "mine",
          }),
          work: createAgendaSelection(graph, {
            ...selectionOptions,
            scope: "work",
          }),
        });
      }
      const notifications = new Map<
        string,
        { memberId: number; task: Task; contexts: Map<number, PhysicalContext> }
      >();
      for (const { contextId, memberId } of entryPairs.values()) {
        const graph = graphs.get(memberId)!;
        const memberSelections = selections.get(memberId)!;
        for (const task of graph.tasksById.values()) {
          const triggerContext = task.effectiveContexts.find(
            (item) => item.id === contextId,
          );
          if (
            !triggerContext ||
            !priorUnavailableByTaskMember.has(`${task.id}:${memberId}`) ||
            task.status !== "actionable" ||
            !task.executable ||
            (task.effectiveOwnerId !== null &&
              task.effectiveOwnerId !== memberId) ||
            (task.scope === "work" && task.effectiveOwnerId !== memberId) ||
            !task.effectiveContexts.some((item) => item.id === contextId) ||
            (triggerContext.kind === "boolean" &&
              !(task.scope === "work"
                ? memberSelections.work
                : memberSelections.household
              ).isExecutableWork(task)) ||
            contextAvailabilityForMember(
              txDb,
              task.effectiveContexts,
              memberId,
              now,
            ).status !== "available"
          ) {
            continue;
          }
          if (!triggerContext.notifyOnAvailable) continue;
          const key = `${task.id}:${memberId}`;
          const notification = notifications.get(key) ?? {
            memberId,
            task,
            contexts: new Map<number, PhysicalContext>(),
          };
          notification.contexts.set(triggerContext.id, triggerContext);
          notifications.set(key, notification);
        }
      }
      for (const { memberId, task, contexts } of notifications.values()) {
        const triggeredContexts = [...contexts.values()].sort(
          (left, right) => left.id - right.id,
        );
        const trigger = triggeredContexts[0];
        if (!trigger) continue;
        tx.update(schema.notificationEvents).set({
          contextRetiredAt: now.toISOString(),
          processedAt: sql`coalesce(${schema.notificationEvents.processedAt}, ${now.toISOString()})`,
        })
          .where(and(
            eq(schema.notificationEvents.kind, "context_entered"),
            eq(schema.notificationEvents.recipientMemberId, memberId),
            eq(schema.notificationEvents.entityType, "task"),
            eq(schema.notificationEvents.entityId, task.id),
            isNull(schema.notificationEvents.contextRetiredAt),
          )).run();
        enqueueNotification(txDb, {
          kind: "context_entered",
          recipientMemberId: memberId,
          actorMemberId: null,
          entityType: "task",
          entityId: task.id,
          entityTitle: `${trigger.name}: ${task.title}`,
          sourceKey: `context:${triggeredContexts.map(({ id }) => id).join(",")}:member:${memberId}:task:${task.id}:entered:${snapshot.observedAt}`,
        });
      }
    }
    return true;
  });
}

export function activeHomeAssistantIntegration(db: Db) {
  return db
    .select()
    .from(schema.homeAssistantIntegrations)
    .where(isNull(schema.homeAssistantIntegrations.revokedAt))
    .get();
}

function activeIntegration(db: Db) {
  return activeHomeAssistantIntegration(db);
}

function isFresh(value: string | null, now: Date): boolean {
  if (value === null) return false;
  const ageMs = now.getTime() - new Date(value).getTime();
  return (
    Number.isFinite(ageMs) &&
    ageMs <= HOME_ASSISTANT_STALE_MS &&
    ageMs >= -HOME_ASSISTANT_MAX_FUTURE_SKEW_MS
  );
}

export function homeAssistantStatus(
  db: Db,
  now = new Date(),
): HomeAssistantIntegrationStatus {
  const integration = activeIntegration(db);
  const storedContexts = db
    .select()
    .from(schema.physicalContexts)
    .where(eq(schema.physicalContexts.source, "home_assistant"))
    .all();
  const people = integration
    ? db
        .select()
        .from(schema.homeAssistantPeople)
        .where(eq(schema.homeAssistantPeople.integrationId, integration.id))
        .all()
    : [];
  const mappings = db.select().from(schema.homeAssistantMemberMappings).all();
  const contexts: PhysicalContext[] = storedContexts.map((context) => {
    const person = people.find(
      (candidate) => candidate.externalId === context.personExternalId,
    );
    const state =
      context.kind === "boolean" &&
      context.active &&
      integration?.protocolVersion === HOME_ASSISTANT_PROTOCOL_VERSION &&
      isFresh(context.observedAt, now) &&
      isFresh(integration.lastUpdateAt, now)
        ? context.state
        : "unknown";
    return {
      ...context,
      state,
      personName: person?.name ?? null,
      mappedMemberId:
        mappings.find(
          (mapping) =>
            mapping.externalPersonId === context.personExternalId,
        )?.memberId ?? null,
    };
  });
  if (!integration) {
    return {
      connected: false,
      instanceId: null,
      protocolVersion: null,
      connectedAt: null,
      lastUpdateAt: null,
      stale: false,
      contexts,
      people: [],
      supportedProtocolVersion: HOME_ASSISTANT_PROTOCOL_VERSION,
      protocolOutdated: false,
      lastRequestPollAt: null,
      workerOnline: false,
      intake: null,
      intakeReady: false,
    };
  }
  const personContexts = db
    .select()
    .from(schema.homeAssistantPersonContexts)
    .all();
  const storedIntake = integration.capabilitiesJson
    ? (JSON.parse(integration.capabilitiesJson) as HomeAssistantIntegrationStatus["intake"])
    : null;
  const intake = storedIntake
    ? { aiTask: storedIntake.aiTask, calendar: storedIntake.calendar }
    : null;
  const protocolOutdated =
    integration.protocolVersion !== HOME_ASSISTANT_PROTOCOL_VERSION;
  const workerOnline =
    integration.lastRequestPollAt !== null &&
    now.getTime() - new Date(integration.lastRequestPollAt).getTime() < 90_000;
  return {
    connected: true,
    instanceId: integration.instanceId,
    protocolVersion: integration.protocolVersion,
    connectedAt: integration.connectedAt,
    lastUpdateAt: integration.lastUpdateAt,
    stale: !isFresh(integration.lastUpdateAt, now),
    contexts,
    people: people.map((person) => ({
      externalId: person.externalId,
      name: person.name,
      state: person.state,
      contexts: personContexts
        .filter((row) => row.personId === person.id)
        .map((row) => contexts.find((context) => context.id === row.contextId))
        .filter((context): context is PhysicalContext => context !== undefined),
      mappedMemberId:
        mappings.find(
          (mapping) => mapping.externalPersonId === person.externalId,
        )?.memberId ?? null,
      observedAt: person.observedAt,
    })),
    supportedProtocolVersion: HOME_ASSISTANT_PROTOCOL_VERSION,
    protocolOutdated,
    lastRequestPollAt: integration.lastRequestPollAt,
    workerOnline,
    intake,
    intakeReady:
      integration.protocolVersion >= 3 &&
      intake?.aiTask.state === "ok",
  };
}

export function setHomeAssistantMemberMapping(
  db: Db,
  externalPersonId: string,
  memberId: number | null,
): void {
  const integration = activeIntegration(db);
  if (!integration) {
    throw AppError.notFound(
      "integration_authentication_required",
      "Home Assistant is not connected.",
    );
  }
  const person = db
    .select()
    .from(schema.homeAssistantPeople)
    .where(
      and(
        eq(schema.homeAssistantPeople.integrationId, integration.id),
        eq(schema.homeAssistantPeople.externalId, externalPersonId),
      ),
    )
    .get();
  if (!person) {
    throw AppError.notFound(
      "identifier_invalid",
      "The Home Assistant person was not found.",
      { externalPersonId },
    );
  }
  db.transaction((tx) => {
    const txDb = tx as unknown as Db;
    const before = tx.select().from(schema.homeAssistantMemberMappings).all();
    tx.delete(schema.homeAssistantMemberMappings)
      .where(
        eq(
          schema.homeAssistantMemberMappings.externalPersonId,
          externalPersonId,
        ),
      )
      .run();
    if (memberId !== null) {
      const member = tx
        .select({ id: schema.members.id })
        .from(schema.members)
        .where(eq(schema.members.id, memberId))
        .get();
      if (!member) {
        throw AppError.notFound(
          "member_not_found",
          "The selected member was not found.",
          { memberId },
        );
      }
      tx.delete(schema.homeAssistantMemberMappings)
        .where(eq(schema.homeAssistantMemberMappings.memberId, memberId))
        .run();
      tx.insert(schema.homeAssistantMemberMappings)
        .values({ memberId, externalPersonId })
        .run();
    }
    const now = new Date();
    const after = tx.select().from(schema.homeAssistantMemberMappings).all();
    const beforeByMember = new Map(before.map((mapping) => [mapping.memberId, mapping.externalPersonId]));
    const afterByMember = new Map(after.map((mapping) => [mapping.memberId, mapping.externalPersonId]));
    const changedMembers = [...new Set([...beforeByMember.keys(), ...afterByMember.keys()])]
      .filter((id) => beforeByMember.get(id) !== afterByMember.get(id));
    if (changedMembers.length > 0) {
      const events = tx.select().from(schema.notificationEvents).where(and(
        eq(schema.notificationEvents.kind, "context_entered"),
        inArray(schema.notificationEvents.recipientMemberId, changedMembers),
        isNull(schema.notificationEvents.contextRetiredAt),
        gt(schema.notificationEvents.createdAt, new Date(now.getTime() - CONTEXT_OPPORTUNITY_TTL_MS).toISOString()),
      )).all();
      const graphs = new Map<number, Graph>();
      for (const event of events) {
        let graph = graphs.get(event.recipientMemberId);
        if (!graph) {
          graph = Graph.load(txDb, householdToday(txDb, now), event.recipientMemberId, now.toISOString());
          graphs.set(event.recipientMemberId, graph);
        }
        const task = event.entityType === "task" ? graph.tasksById.get(event.entityId) : undefined;
        if (task?.effectiveContexts.some((context) =>
          (context.kind ?? "zone") === "zone" || context.applicability === "person")) {
          retireContextOpportunity(txDb, event.id, now);
        }
      }
    }
    reconcileContextNotificationOpportunities(txDb, now);
  });
}

export function contextAvailabilityForMember(
  db: Db,
  requiredContexts: PhysicalContext[],
  memberId: number,
  now = new Date(),
): ContextAvailability {
  if (requiredContexts.length === 0) {
    return { status: "available", availableNow: true, missingContexts: [] };
  }
  const contextRows = db
    .select()
    .from(schema.physicalContexts)
    .where(
      inArray(
        schema.physicalContexts.id,
        requiredContexts.map((context) => context.id),
      ),
    )
    .all() as PhysicalContext[];
  const contextsById = new Map(
    contextRows.map((context) => [context.id, context]),
  );
  const contexts = requiredContexts.map(
    (context) => contextsById.get(context.id) ?? context,
  );
  const integration = activeIntegration(db);
  if (!integration || !isFresh(integration.lastUpdateAt, now)) {
    return { status: "unknown", availableNow: true, missingContexts: [] };
  }
  const mappings = db.select().from(schema.homeAssistantMemberMappings).all();
  const mapping = mappings.find((row) => row.memberId === memberId);
  const mappingsByPerson = new Map(
    mappings.map((row) => [row.externalPersonId, row]),
  );
  const person = mapping
    ? db
        .select()
        .from(schema.homeAssistantPeople)
        .where(
          and(
            eq(schema.homeAssistantPeople.integrationId, integration.id),
            eq(
              schema.homeAssistantPeople.externalId,
              mapping.externalPersonId,
            ),
          ),
        )
        .get()
    : undefined;
  const personKnown =
    person?.integrationId === integration.id &&
    person.state === "known" &&
    isFresh(person.observedAt, now);
  const present = new Set(
    personKnown && person
      ? db
          .select({ contextId: schema.homeAssistantPersonContexts.contextId })
          .from(schema.homeAssistantPersonContexts)
          .where(eq(schema.homeAssistantPersonContexts.personId, person.id))
          .all()
          .map((row) => row.contextId)
      : [],
  );
  const missingContexts: PhysicalContext[] = [];
  let unknown = false;
  for (const context of contexts) {
    if (!contextsById.has(context.id) || !context.active) {
      unknown = true;
      continue;
    }
    if ((context.kind ?? "zone") === "zone") {
      if (!personKnown) unknown = true;
      else if (!present.has(context.id)) missingContexts.push(context);
      continue;
    }

    if (context.applicability === "person") {
      const applicableMapping = context.personExternalId
        ? mappingsByPerson.get(context.personExternalId)
        : undefined;
      if (!applicableMapping) {
        unknown = true;
        continue;
      }
      if (applicableMapping.memberId !== memberId) {
        missingContexts.push(context);
        continue;
      }
    }
    if (
      !context.active ||
      integration.protocolVersion !== HOME_ASSISTANT_PROTOCOL_VERSION ||
      !isFresh(context.observedAt ?? null, now)
    ) {
      unknown = true;
      continue;
    }
    if (context.state === "off") missingContexts.push(context);
    else if (context.state !== "on") unknown = true;
  }
  if (missingContexts.length > 0) {
    return { status: "unavailable", availableNow: false, missingContexts };
  }
  return unknown
    ? { status: "unknown", availableNow: true, missingContexts: [] }
    : { status: "available", availableNow: true, missingContexts: [] };
}

export function contextAvailabilityForHousehold(
  db: Db,
  requiredContexts: PhysicalContext[],
  now = new Date(),
): ContextAvailability {
  const memberIds = requiredContexts.some((context) => (context.kind ?? "zone") === "zone")
    ? db.select({ memberId: schema.homeAssistantMemberMappings.memberId })
        .from(schema.homeAssistantMemberMappings).all().map((row) => row.memberId)
    : db.select({ memberId: schema.members.id })
        .from(schema.members).all().map((row) => row.memberId);
  if (memberIds.length === 0) {
    return contextAvailabilityForMember(db, requiredContexts, -1, now);
  }
  const results = memberIds.map((memberId) =>
    contextAvailabilityForMember(db, requiredContexts, memberId, now),
  );
  if (results.some((result) => result.status === "available")) {
    return { status: "available", availableNow: true, missingContexts: [] };
  }
  if (results.some((result) => result.status === "unknown")) {
    return { status: "unknown", availableNow: true, missingContexts: [] };
  }
  return {
    status: "unavailable",
    availableNow: false,
    missingContexts: requiredContexts,
  };
}

function retireContextOpportunity(db: Db, eventId: number, now: Date): void {
  const retiredAt = now.toISOString();
  db.update(schema.notificationEvents)
    .set({
      contextRetiredAt: retiredAt,
      processedAt: sql`coalesce(${schema.notificationEvents.processedAt}, ${retiredAt})`,
    })
    .where(and(
      eq(schema.notificationEvents.id, eventId),
      eq(schema.notificationEvents.kind, "context_entered"),
      isNull(schema.notificationEvents.contextRetiredAt),
    ))
    .run();
}

export function retireTaskContextOpportunities(db: Db, taskId: number, now: Date): void {
  const events = db.select({ id: schema.notificationEvents.id })
    .from(schema.notificationEvents)
    .where(and(
      eq(schema.notificationEvents.kind, "context_entered"),
      eq(schema.notificationEvents.entityType, "task"),
      eq(schema.notificationEvents.entityId, taskId),
      isNull(schema.notificationEvents.contextRetiredAt),
      gt(schema.notificationEvents.createdAt, new Date(now.getTime() - CONTEXT_OPPORTUNITY_TTL_MS).toISOString()),
    )).all();
  for (const event of events) retireContextOpportunity(db, event.id, now);
}

export function contextOpportunityIsCurrent(
  db: Db,
  eventId: number,
  now: Date,
  graph?: Graph,
): boolean {
  const event = db.select().from(schema.notificationEvents)
    .where(eq(schema.notificationEvents.id, eventId)).get();
  if (!event || event.kind !== "context_entered") {
    return false;
  }
  if (event.contextRetiredAt !== null) {
    db.update(schema.notificationEvents)
      .set({
        processedAt: sql`coalesce(${schema.notificationEvents.processedAt}, ${now.toISOString()})`,
      })
      .where(and(
        eq(schema.notificationEvents.id, event.id),
        isNull(schema.notificationEvents.processedAt),
      ))
      .run();
    return false;
  }
  const deadline = new Date(event.createdAt).getTime() + CONTEXT_OPPORTUNITY_TTL_MS;
  if (!Number.isFinite(deadline) || deadline <= now.getTime()) {
    retireContextOpportunity(db, event.id, now);
    return false;
  }

  const recipientGraph = graph ??
    Graph.load(db, householdToday(db, now), event.recipientMemberId, now.toISOString());
  const task = event.entityType === "task"
    ? recipientGraph.tasksById.get(event.entityId)
    : undefined;
  const preferences = db.select({ contextEntered: schema.pushNotificationPreferences.contextEntered })
    .from(schema.pushNotificationPreferences)
    .where(eq(schema.pushNotificationPreferences.memberId, event.recipientMemberId)).get();
  if (
    preferences?.contextEntered === false ||
    !task ||
    task.kind !== "action" ||
    task.status !== "actionable" ||
    !task.executable ||
    recipientGraph.isEffectivelyDeferred(task.id) ||
    task.effectiveContexts.length === 0 ||
    (task.effectiveOwnerId !== null &&
      task.effectiveOwnerId !== event.recipientMemberId) ||
    (task.scope === "work" &&
      task.effectiveOwnerId !== event.recipientMemberId)
  ) {
    retireContextOpportunity(db, event.id, now);
    return false;
  }

  const episode = /^context:([\d,]+):member:(\d+):task:(\d+):entered:/.exec(
    event.sourceKey,
  );
  let triggeredContexts = task.effectiveContexts;
  if (event.sourceKey.startsWith("context:")) {
    const identityMatches = episode !== null &&
      Number(episode[2]) === event.recipientMemberId &&
      Number(episode[3]) === task.id;
    const triggerIds = episode?.[1]?.split(",").map(Number) ?? [];
    triggeredContexts = task.effectiveContexts.filter(({ id }) => triggerIds.includes(id));
    if (
      !identityMatches ||
      triggerIds.length === 0 ||
      triggeredContexts.length !== triggerIds.length ||
      triggeredContexts.some((context) => !context.notifyOnAvailable)
    ) {
      retireContextOpportunity(db, event.id, now);
      return false;
    }
  }

  if (
    contextAvailabilityForMember(
      db,
      task.effectiveContexts,
      event.recipientMemberId,
      now,
    ).status !== "available"
  ) {
    retireContextOpportunity(db, event.id, now);
    return false;
  }

  if (triggeredContexts.some((context) => context.kind === "boolean")) {
    const selection = createAgendaSelection(recipientGraph, {
      now: now.toISOString(),
      executionDate: householdToday(db, now),
      householdTimezone: householdTimezone(db),
      memberId: event.recipientMemberId,
      scope: task.scope === "work" ? "work" : "mine",
      contextAvailability: (candidate: Task) =>
        contextAvailabilityForMember(
          db,
          candidate.effectiveContexts,
          event.recipientMemberId,
          now,
        ),
    });
    if (!selection.isExecutableWork(task)) {
      retireContextOpportunity(db, event.id, now);
      return false;
    }
  }
  return true;
}

export function reconcileContextNotificationOpportunities(
  db: Db,
  now: Date,
): void {
  const nowIso = now.toISOString();
  const liveAfter = new Date(now.getTime() - CONTEXT_OPPORTUNITY_TTL_MS).toISOString();
  db.update(schema.notificationEvents)
    .set({
      contextRetiredAt: nowIso,
      processedAt: sql`coalesce(${schema.notificationEvents.processedAt}, ${nowIso})`,
    })
    .where(and(
      eq(schema.notificationEvents.kind, "context_entered"),
      isNull(schema.notificationEvents.contextRetiredAt),
      lte(schema.notificationEvents.createdAt, liveAfter),
    ))
    .run();

  const graphs = new Map<number, Graph>();
  const liveEvents = db.select({
    id: schema.notificationEvents.id,
    recipientMemberId: schema.notificationEvents.recipientMemberId,
  })
    .from(schema.notificationEvents)
    .where(and(
      eq(schema.notificationEvents.kind, "context_entered"),
      isNull(schema.notificationEvents.contextRetiredAt),
      gt(schema.notificationEvents.createdAt, liveAfter),
    ))
    .all();
  for (const event of liveEvents) {
    let graph = graphs.get(event.recipientMemberId);
    if (!graph) {
      graph = Graph.load(
        db,
        householdToday(db, now),
        event.recipientMemberId,
        nowIso,
      );
      graphs.set(event.recipientMemberId, graph);
    }
    contextOpportunityIsCurrent(db, event.id, now, graph);
  }
}
