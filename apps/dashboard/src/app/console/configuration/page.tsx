import { CLIENTS, clientConfig } from "@toolyard/cli/config";
import { requireOwner, runtime } from "../../../lib/gateway";
export default async function Configuration({
  searchParams,
}: {
  searchParams: Promise<{ client?: string }>;
}) {
  await requireOwner();
  const client = (await searchParams).client ?? "cursor";
  const choice = CLIENTS.find((value) => value === client) ?? "cursor";
  const { origin } = await runtime();
  return (
    <section>
      <p className="eyebrow">CONNECT AN AGENT</p>
      <h1>Client configuration</h1>
      <p>
        Merge this snippet into your client's existing configuration. It
        references your key without embedding it. New agents have no access
        until you assign a profile.
      </p>
      <form method="get">
        <label>
          Client
          <select name="client" defaultValue={choice}>
            {CLIENTS.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
        <button type="submit">Generate configuration</button>
      </form>
      <pre>{clientConfig(choice, origin)}</pre>
      <p>
        Set TOOLYARD_AGENT_KEY privately in the client's environment. VS Code
        prompts for it; Desktop uses the bundled stdio bridge and protected
        local key file. OAuth-capable clients can instead use owner consent.
      </p>
    </section>
  );
}
