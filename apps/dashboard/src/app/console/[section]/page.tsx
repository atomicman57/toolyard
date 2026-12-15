import Link from "next/link";
import { notFound } from "next/navigation";
import { ChangeForm } from "../../../components/change-form";
import { visibleText } from "../../../lib/display";
import { admin } from "../../../lib/gateway";
export const dynamic = "force-dynamic";
type RecordRow = Record<string, unknown>;
/** The gateway lists one status at a time, pending unless asked. */
const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
];
const str = (row: RecordRow, key: string) => String(row[key] ?? "");
const Hidden = ({ name, value }: { name: string; value: string }) => (
  <input type="hidden" name={name} value={value} />
);
const Field = ({
  name,
  label,
  type = "text",
  value,
}: {
  name: string;
  label: string;
  type?: string;
  value?: string;
}) => (
  <label>
    {label}
    <input
      name={name}
      type={type}
      defaultValue={value}
      required={type !== "password"}
      autoComplete="off"
    />
  </label>
);
export default async function Section({
  params,
  searchParams,
}: {
  params: Promise<{ section: string }>;
  searchParams: Promise<{ after?: string; status?: string }>;
}) {
  const { section } = await params;
  const { after, status: asked = "pending" } = await searchParams;
  const status = APPROVAL_STATUSES.includes(asked) ? asked : "pending";
  if (
    ![
      "servers",
      "tools",
      "agents",
      "profiles",
      "approvals",
      "audit",
      "health",
    ].includes(section)
  )
    notFound();
  const query = (cursor?: string) => {
    const values = new URLSearchParams({
      ...(section === "approvals" ? { status } : {}),
      ...(cursor ? { after: cursor } : {}),
    }).toString();
    return values && `?${values}`;
  };
  const data: unknown = await admin(`/${section}${query(after)}`);
  const rows = (
    Array.isArray(data)
      ? data
      : ((data as { approvals?: unknown[]; rows?: unknown[] }).approvals ??
        (data as { rows?: unknown[] }).rows ??
        [])
  ) as RecordRow[];
  const next = Array.isArray(data)
    ? null
    : (data as { next?: string | number }).next;
  const profiles =
    section === "agents"
      ? await admin<Array<{ id: string; name: string }>>("/profiles")
      : [];
  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">YOUR TOOLYARD</p>
          <h1>{section}</h1>
        </div>
        <p>
          {section === "approvals"
            ? "Review the exact action before it runs."
            : section === "tools"
              ? "Changed definitions stay quarantined until you approve them."
              : "Permissions are explicit. New agents start with no access."}
        </p>
      </div>
      {section === "servers" && (
        <details className="card">
          <summary>Add an HTTP server</summary>
          <ChangeForm operation="server-add" label="Register server">
            <Field name="id" label="Server ID" />
            <Field name="slug" label="Slug" />
            <Field name="name" label="Display name" />
            <Field name="url" label="HTTPS MCP URL" type="url" />
            <label>
              Authentication
              <select name="authKind">
                <option value="none">None</option>
                <option value="bearer">Bearer token</option>
                <option value="oauth">OAuth</option>
              </select>
            </label>
            <Field
              name="credential"
              label="Bearer token (if needed)"
              type="password"
            />
          </ChangeForm>
        </details>
      )}
      {section === "agents" && (
        <details className="card">
          <summary>Issue an agent key</summary>
          <ChangeForm operation="agent-add" label="Create agent">
            <Field name="name" label="Agent name" />
          </ChangeForm>
        </details>
      )}
      {section === "profiles" && (
        <details className="card">
          <summary>Create a profile</summary>
          <ChangeForm operation="profile-add" label="Create profile">
            <Field name="name" label="Profile name" />
          </ChangeForm>
        </details>
      )}
      {section === "approvals" && (
        <p>
          {APPROVAL_STATUSES.map((name, index) => (
            <span key={name}>
              {index > 0 && " · "}
              <Link
                href={`/console/approvals?status=${name}`}
                {...(name === status ? { "aria-current": "page" } : {})}
              >
                {name}
              </Link>
            </span>
          ))}
        </p>
      )}
      {rows.length === 0 && (
        <div className="empty">
          {section === "approvals"
            ? `No ${status} approvals.`
            : "Nothing here yet. Start with a server, review its tools, then assign an agent profile."}
        </div>
      )}
      <div className="cards">
        {
          await Promise.all(
            rows.map(async (row, index) => {
              const id = str(row, "id");
              if (section === "servers")
                return (
                  <article className="card" key={id}>
                    <div className="card-title">
                      <h2>{str(row, "displayName")}</h2>
                      <span className="badge">
                        {row["enabled"] ? "Enabled" : "Disabled"}
                      </span>
                    </div>
                    <p>
                      <code>{str(row, "slug")}</code> · {str(row, "transport")}{" "}
                      · credential {str(row, "credential")}
                    </p>
                    <ChangeForm operation="server-sync" label="Sync tools">
                      <Hidden name="id" value={id} />
                    </ChangeForm>
                    <ChangeForm
                      operation="server-toggle"
                      label={row["enabled"] ? "Disable" : "Enable"}
                    >
                      <Hidden name="id" value={id} />
                      <Hidden
                        name="enabled"
                        value={row["enabled"] ? "false" : "true"}
                      />
                    </ChangeForm>
                    {row["authKind"] === "oauth" && (
                      <ChangeForm
                        operation="oauth-connect"
                        label="Connect OAuth"
                      >
                        <Hidden name="id" value={id} />
                      </ChangeForm>
                    )}
                  </article>
                );
              if (section === "tools")
                return (
                  <article
                    className="card"
                    key={str(row, "serverId") + str(row, "name")}
                  >
                    <div className="card-title">
                      <h2>
                        {str(row, "serverId")} / {str(row, "name")}
                      </h2>
                      <span className="badge">
                        {row["approvedFingerprint"] === row["fingerprint"]
                          ? "Approved"
                          : "Quarantined"}
                      </span>
                    </div>
                    <details>
                      <summary>Review definition changes</summary>
                      <h3>Previously approved</h3>
                      <pre>
                        {visibleText(
                          str(row, "approvedDefinition") ||
                            "No approved definition",
                        )}
                      </pre>
                      <h3>Current observation</h3>
                      <pre>{visibleText(str(row, "definition"))}</pre>
                    </details>
                    <ChangeForm
                      operation="tool-approve"
                      label="Approve this fingerprint"
                    >
                      <Hidden name="id" value={str(row, "serverId")} />
                      <Hidden name="tool" value={str(row, "name")} />
                      <Hidden
                        name="fingerprint"
                        value={str(row, "fingerprint")}
                      />
                    </ChangeForm>
                    <ChangeForm operation="tool-risk" label="Set risk">
                      <Hidden name="id" value={str(row, "serverId")} />
                      <Hidden name="tool" value={str(row, "name")} />
                      <label>
                        Owner risk
                        <select name="risk" defaultValue={str(row, "risk")}>
                          <option value="">Infer conservatively</option>
                          {[
                            "read",
                            "write",
                            "destructive",
                            "money",
                            "message",
                          ].map((risk) => (
                            <option key={risk}>{risk}</option>
                          ))}
                        </select>
                      </label>
                    </ChangeForm>
                  </article>
                );
              if (section === "agents") {
                const assigned = await admin<{ profileIds: string[] }>(
                  `/agents/${encodeURIComponent(id)}/profiles`,
                );
                return (
                  <article className="card" key={id}>
                    <h2>{str(row, "name")}</h2>
                    <p>
                      Key prefix <code>{str(row, "keyPrefix")}</code> ·{" "}
                      {row["revokedAt"] ? "Revoked" : "Active"}
                    </p>
                    {!row["revokedAt"] && (
                      <>
                        <ChangeForm
                          operation="agent-profiles"
                          label="Assign profiles"
                        >
                          <Hidden name="id" value={id} />
                          <fieldset>
                            <legend>Allowed profiles</legend>
                            {profiles.map((profile) => (
                              <label key={profile.id}>
                                <input
                                  type="checkbox"
                                  name="profileIds"
                                  value={profile.id}
                                  defaultChecked={assigned.profileIds.includes(
                                    profile.id,
                                  )}
                                />
                                {profile.name}
                              </label>
                            ))}
                          </fieldset>
                        </ChangeForm>
                        <ChangeForm
                          operation="agent-rotate"
                          label="Rotate API key"
                        >
                          <Hidden name="id" value={id} />
                        </ChangeForm>
                        <ChangeForm
                          operation="agent-revoke"
                          label="Revoke agent"
                        >
                          <Hidden name="id" value={id} />
                        </ChangeForm>
                      </>
                    )}
                  </article>
                );
              }
              if (section === "profiles") {
                const rules = await admin<RecordRow[]>(
                  `/profiles/${encodeURIComponent(id)}/rules`,
                );
                return (
                  <article className="card" key={id}>
                    <h2>{str(row, "name")}</h2>
                    {rules.map((rule) => (
                      <div className="rule" key={str(rule, "id")}>
                        <code>
                          {str(rule, "serverGlob")} / {str(rule, "toolGlob")}
                        </code>{" "}
                        → {str(rule, "effect")} (priority{" "}
                        {str(rule, "priority")})
                        <ChangeForm operation="rule-delete" label="Remove rule">
                          <Hidden name="id" value={id} />
                          <Hidden name="rule" value={str(rule, "id")} />
                        </ChangeForm>
                      </div>
                    ))}
                    <details>
                      <summary>Add rule</summary>
                      <ChangeForm operation="rule-add" label="Add rule">
                        <Hidden name="id" value={id} />
                        <Field name="serverGlob" label="Server pattern" />
                        <Field name="toolGlob" label="Tool pattern" />
                        <label>
                          Decision
                          <select name="effect">
                            <option value="deny">Deny</option>
                            <option value="approve">Require approval</option>
                            <option value="allow">Allow</option>
                          </select>
                        </label>
                        <Field
                          name="priority"
                          label="Priority"
                          type="number"
                          value="0"
                        />
                      </ChangeForm>
                    </details>
                  </article>
                );
              }
              if (section === "approvals")
                return (
                  <article className="card" key={id}>
                    <div className="card-title">
                      <h2>{str(row, "tool")}</h2>
                      <span className="badge">{str(row, "status")}</span>
                    </div>
                    <p>
                      Agent <code>{str(row, "agentId")}</code> · expires{" "}
                      {new Date(Number(row["expiresAt"])).toISOString()}
                    </p>
                    <p>
                      Arguments hash <code>{str(row, "argsHash")}</code>
                    </p>
                    <pre>
                      {row["args"]
                        ? visibleText(JSON.stringify(row["args"], null, 2))
                        : "Arguments removed after terminal decision."}
                    </pre>
                    {row["status"] === "pending" && (
                      <ChangeForm
                        operation="approval-decide"
                        label="Confirm decision"
                      >
                        <Hidden name="id" value={id} />
                        <label>
                          Decision
                          <select name="decision">
                            <option value="denied">Deny</option>
                            <option value="approved">
                              Approve exact action once
                            </option>
                          </select>
                        </label>
                      </ChangeForm>
                    )}
                  </article>
                );
              return (
                <article className="card" key={id || String(index)}>
                  <h2>
                    {section === "health"
                      ? str(row, "serverId")
                      : `Event ${str(row, "sequence")}`}
                  </h2>
                  <pre>
                    {visibleText(
                      JSON.stringify(
                        section === "audit"
                          ? JSON.parse(str(row, "payload"))
                          : row,
                        null,
                        2,
                      ),
                    )}
                  </pre>
                  {section === "audit" && (
                    <details>
                      <summary>Chain proof</summary>
                      <pre>{str(row, "hash")}</pre>
                    </details>
                  )}
                </article>
              );
            }),
          )
        }
      </div>
      {next != null && (
        <Link
          className="next"
          href={`/console/${section}${query(String(next))}`}
        >
          Next page →
        </Link>
      )}
      {section === "audit" && (
        <p>
          <Link href="/audit/export">Download audit JSON</Link> ·{" "}
          <Link href="/audit/export?format=csv">Download CSV</Link> · Verify a
          complete export with the CLI and keep an external head checkpoint.
        </p>
      )}
    </>
  );
}
