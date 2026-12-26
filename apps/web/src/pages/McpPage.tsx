import { useMemo, useState } from "react";
import type { McpAgent, McpAgentToken, WorkItemScope } from "@machbar/shared";
import { Link } from "react-router-dom";
import { ErrorState, LoadingState } from "../components/AsyncStates";
import { PageHeader } from "../components/PageHeader";
import { api } from "../lib/api";
import { localizedErrorMessage } from "../lib/errorMessage";
import { useAsync } from "../lib/useAsync";
import { useIdentity } from "../lib/identity";
import { useStrings } from "../lib/strings";

export function McpPage() {
  const strings = useStrings();
  const { members } = useIdentity();
  const { data: agents, loading, error, reload } = useAsync(
    () => api.listMcpAgents(),
    [],
  );
  const [name, setName] = useState("Copilot");
  const [scope, setScope] = useState<WorkItemScope>("work");
  const [credentialType, setCredentialType] = useState<"bearer" | "pocket_id">(
    "bearer",
  );
  const [issuerUrl, setIssuerUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [canRead, setCanRead] = useState(true);
  const [canWrite, setCanWrite] = useState(false);
  const [created, setCreated] = useState<McpAgentToken | null>(null);
  const [reregisteringAgent, setReregisteringAgent] = useState<McpAgent | null>(
    null,
  );
  const [preReregisterDraft, setPreReregisterDraft] = useState<{
    name: string;
    scope: WorkItemScope;
    credentialType: "bearer" | "pocket_id";
    issuerUrl: string;
    clientId: string;
    canRead: boolean;
    canWrite: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const endpoint = useMemo(
    () =>
      created
        ? new URL(created.endpoint, window.location.origin).toString()
        : "",
    [created],
  );

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await action();
      reload();
    } catch (cause) {
      setActionError(localizedErrorMessage(cause, strings));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="more-page">
      <PageHeader title={strings.mcp} />
      <Link to="/more" className="btn btn-ghost">
        {strings.back}
      </Link>
      {loading ? <LoadingState /> : null}
      {error ? <ErrorState message={error} onRetry={reload} /> : null}
      {actionError ? <p role="alert">{actionError}</p> : null}

      <div className="stack">
        <section className="card more-setting-card">
          <h2>{strings.mcpCreateAgent}</h2>
          <p className="text-muted">{strings.mcpCreateHint}</p>
          {reregisteringAgent ? (
            <div
              className="stack"
              role="status"
              aria-label={strings.mcpReregister}
            >
              <p>{strings.mcpReregisterWarning}</p>
              <p>
                <strong>{strings.mcpMember}:</strong>{" "}
                {members.find((member) => member.id === reregisteringAgent.memberId)
                  ?.name ?? strings.mcpUnknownMember}
              </p>
              <p>
                <strong>{strings.mcpScope}:</strong>{" "}
                {scope === "work"
                  ? strings.mcpScopeWork
                  : strings.mcpScopeHousehold}
              </p>
              <p>
                <strong>{strings.mcpPermissions}:</strong>{" "}
                {[
                  canRead ? strings.mcpReadPermission : "",
                  canWrite ? strings.mcpWritePermission : "",
                ].filter(Boolean).join(", ")}
              </p>
              <p className="text-muted">{strings.mcpFreshTokenRequired}</p>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  if (preReregisterDraft) {
                    setName(preReregisterDraft.name);
                    setScope(preReregisterDraft.scope);
                    setCredentialType(preReregisterDraft.credentialType);
                    setIssuerUrl(preReregisterDraft.issuerUrl);
                    setClientId(preReregisterDraft.clientId);
                    setCanRead(preReregisterDraft.canRead);
                    setCanWrite(preReregisterDraft.canWrite);
                  }
                  setReregisteringAgent(null);
                  setPreReregisterDraft(null);
                }}
              >
                {strings.mcpCancelReregister}
              </button>
            </div>
          ) : null}
          <label className="field">
            <span>{strings.mcpAgentName}</span>
            <input
              value={name}
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="field">
            <span>{strings.mcpCredentialType}</span>
            <select
              value={credentialType}
              disabled={reregisteringAgent !== null}
              onChange={(event) =>
                setCredentialType(
                  event.target.value as "bearer" | "pocket_id",
                )
              }
            >
              <option value="bearer">{strings.mcpBearerCredential}</option>
              <option value="pocket_id">{strings.mcpPocketIdCredential}</option>
            </select>
          </label>
          {credentialType === "pocket_id" ? (
            <>
              <label className="field">
                <span>{strings.mcpIssuer}</span>
                <input
                  type="url"
                  value={issuerUrl}
                  onChange={(event) => setIssuerUrl(event.target.value)}
                  autoComplete="url"
                  readOnly={reregisteringAgent !== null}
                />
              </label>
              <label className="field">
                <span>{strings.mcpClientId}</span>
                <input
                  value={clientId}
                  onChange={(event) => setClientId(event.target.value)}
                  autoComplete="off"
                  readOnly={reregisteringAgent !== null}
                />
              </label>
              <label className="field">
                <span>
                  <input
                    type="checkbox"
                    checked={canRead}
                    onChange={(event) => setCanRead(event.target.checked)}
                  />
                  {" "}{strings.mcpReadPermission}
                </span>
              </label>
              <label className="field">
                <span>
                  <input
                    type="checkbox"
                    checked={canWrite}
                    onChange={(event) => setCanWrite(event.target.checked)}
                  />
                  {" "}{strings.mcpWritePermission}
                </span>
              </label>
              <p className="text-muted">{strings.mcpPocketIdMappingHint}</p>
            </>
          ) : null}
          <label className="field">
            <span>{strings.mcpScope}</span>
            <select
              value={scope}
              onChange={(event) =>
                setScope(event.target.value as WorkItemScope)
              }
            >
              <option value="work">{strings.mcpScopeWork}</option>
              <option value="household">{strings.mcpScopeHousehold}</option>
            </select>
          </label>
          <p className="text-muted">
            {scope === "work"
              ? strings.mcpScopeWorkHint
              : strings.mcpScopeHouseholdHint}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              busy ||
              name.trim() === "" ||
              (credentialType === "pocket_id" &&
                (!issuerUrl.trim() ||
                  !clientId.trim() ||
                  (!canRead && !canWrite)))
            }
            onClick={() =>
              void run(async () => {
                const result = reregisteringAgent
                  ? await api.reregisterMcpAgent(reregisteringAgent.id, {
                      name,
                      scope,
                      canRead,
                      canWrite,
                    })
                  : await api.createMcpAgent(
                      name,
                      scope,
                      credentialType === "pocket_id"
                        ? {
                            credentialType,
                            issuerUrl: issuerUrl.trim(),
                            clientId: clientId.trim(),
                            canRead,
                            canWrite,
                          }
                        : undefined,
                    );
                setCreated(result);
                setReregisteringAgent(null);
                setPreReregisterDraft(null);
              })
            }
          >
            {reregisteringAgent
              ? strings.mcpReregisterSubmit
              : credentialType === "bearer"
              ? strings.mcpCreate
              : strings.mcpCreateMapping}
          </button>

          {created?.token ? (
            <div className="stack" role="status">
              <strong>{strings.mcpTokenOnce}</strong>
              <label className="field">
                <span>{strings.mcpEndpoint}</span>
                <input readOnly value={endpoint} />
              </label>
              <label className="field">
                <span>{strings.mcpToken}</span>
                <textarea readOnly rows={3} value={created.token} />
              </label>
              <p className="text-muted">{strings.mcpConfigureHint}</p>
            </div>
          ) : null}
          {created?.agent.credentialType === "pocket_id" ? (
            <p className="text-muted" role="status">
              {strings.mcpMappingCreated}
            </p>
          ) : null}
        </section>

        <section className="card more-setting-card">
          <h2>{strings.mcpAgents}</h2>
          {agents?.length ? (
            <ul className="stack">
              {agents.map((agent) => (
                <li key={agent.id} className="row-between">
                  <span>
                    <strong>{agent.name}</strong>
                    <small className="list-link-description">
                      {agent.scope === "work"
                        ? strings.mcpScopeWork
                        : strings.mcpScopeHousehold}
                      {" · "}
                      {strings.mcpMember}:{" "}
                      {members.find((member) => member.id === agent.memberId)
                        ?.name ?? strings.mcpUnknownMember}
                      {" · "}
                      {agent.credentialType === "pocket_id"
                        ? strings.mcpPocketIdCredential
                        : strings.mcpBearerCredential}
                      {agent.credentialType === "pocket_id"
                        ? ` · ${agent.canRead ? strings.mcpReadPermission : ""}${agent.canRead && agent.canWrite ? ", " : ""}${agent.canWrite ? strings.mcpWritePermission : ""}`
                        : ""}
                      {agent.revokedAt ? ` · ${strings.mcpRevoked}` : ""}
                    </small>
                  </span>
                  {!agent.revokedAt ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await api.revokeMcpAgent(agent.id);
                          if (created?.agent.id === agent.id) setCreated(null);
                        })
                      }
                    >
                      {strings.mcpRevoke}
                    </button>
                  ) : null}
                  {agent.canReregister ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || reregisteringAgent !== null}
                      onClick={() => {
                        setPreReregisterDraft({
                          name,
                          scope,
                          credentialType,
                          issuerUrl,
                          clientId,
                          canRead,
                          canWrite,
                        });
                        setName(agent.name);
                        setScope(agent.scope);
                        setCredentialType("pocket_id");
                        setIssuerUrl(agent.issuerUrl ?? "");
                        setClientId(agent.clientId ?? "");
                        setCanRead(agent.canRead);
                        setCanWrite(agent.canWrite);
                        setCreated(null);
                        setActionError(null);
                        setReregisteringAgent(agent);
                      }}
                    >
                      {strings.mcpReregister}
                    </button>
                  ) : agent.credentialType === "pocket_id" && agent.revokedAt ? (
                    <small className="text-muted">
                      {strings.mcpReregisterUnavailable}
                    </small>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">{strings.mcpNoAgents}</p>
          )}
        </section>
      </div>
    </div>
  );
}
