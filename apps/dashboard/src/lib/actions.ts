"use server";
import { revalidatePath } from "next/cache";
import { admin } from "./gateway";

interface State {
  message: string;
  key?: string;
  url?: string;
}
export async function perform(
  _previous: State,
  form: FormData,
): Promise<State> {
  const text = (name: string) => {
    const value = form.get(name);
    if (typeof value !== "string" || value.length > 8192)
      throw new Error("Invalid input");
    return value;
  };
  const id = () => encodeURIComponent(text("id"));
  try {
    switch (text("operation")) {
      case "server-add": {
        const serverId = text("id");
        await admin("/servers", "POST", {
          id: serverId,
          slug: text("slug"),
          displayName: text("name"),
          transport: "http",
          url: text("url"),
          authKind: text("authKind"),
          enabled: true,
        });
        const secret = form.get("credential");
        if (typeof secret === "string" && secret)
          await admin(
            `/servers/${encodeURIComponent(serverId)}/credential`,
            "PUT",
            { value: secret },
          );
        break;
      }
      case "server-sync":
        await admin(`/servers/${id()}/sync`, "POST", {});
        break;
      case "server-toggle":
        await admin(`/servers/${id()}`, "PATCH", {
          enabled: text("enabled") === "true",
        });
        break;
      case "oauth-connect": {
        const result = await admin<{ authorizationUrl: string }>(
          `/servers/${id()}/oauth/connect`,
          "POST",
          {},
        );
        return {
          message: "Open the server's sign-in page to connect.",
          url: result.authorizationUrl,
        };
      }
      case "tool-approve":
        await admin(`/servers/${id()}/approve`, "POST", {
          name: text("tool"),
          fingerprint: text("fingerprint"),
        });
        break;
      case "tool-risk":
        await admin(`/servers/${id()}/risk`, "POST", {
          name: text("tool"),
          risk: text("risk") || null,
        });
        break;
      case "profile-add":
        await admin("/profiles", "POST", { name: text("name") });
        break;
      case "rule-add":
        await admin(`/profiles/${id()}/rules`, "POST", {
          serverGlob: text("serverGlob"),
          toolGlob: text("toolGlob"),
          effect: text("effect"),
          priority: Number(text("priority")),
        });
        break;
      case "rule-delete":
        await admin(
          `/profiles/${id()}/rules/${encodeURIComponent(text("rule"))}`,
          "DELETE",
        );
        break;
      case "agent-add": {
        const result = await admin<{ key: string }>("/agents", "POST", {
          name: text("name"),
        });
        revalidatePath("/console", "layout");
        return {
          message: "Agent created with no tool access. Assign profiles next.",
          key: result.key,
        };
      }
      case "agent-rotate": {
        const result = await admin<{ key: string }>(
          `/agents/${id()}/rotate`,
          "POST",
          {},
        );
        revalidatePath("/console", "layout");
        return { message: "Previous API key revoked.", key: result.key };
      }
      case "agent-revoke":
        await admin(`/agents/${id()}/revoke`, "POST", {});
        break;
      case "agent-profiles":
        await admin(`/agents/${id()}/profiles`, "PUT", {
          profileIds: form
            .getAll("profileIds")
            .filter((value) => typeof value === "string"),
        });
        break;
      case "approval-decide": {
        const decision = text("decision");
        if (!["approved", "denied"].includes(decision))
          throw new Error("Invalid decision");
        await admin(`/approvals/${id()}/${decision}`, "POST", {});
        break;
      }
      default:
        throw new Error("Unknown action");
    }
    revalidatePath("/console", "layout");
    return { message: "Saved." };
  } catch {
    return {
      message:
        "The change was refused. Refresh the page and check the current state.",
    };
  }
}
