import { admin } from "../../../lib/gateway";
export async function GET(request: Request) {
  const rows: unknown[] = [];
  let after = 0;
  for (let page = 0; page < 100; page++) {
    const result = await admin<{ rows: unknown[]; next: number | null }>(
      `/audit?after=${after}`,
    );
    rows.push(...result.rows);
    if (result.next === null) {
      if (new URL(request.url).searchParams.get("format") === "csv") {
        const columns = [
          "sequence",
          "id",
          "at",
          "kind",
          "agentId",
          "tool",
          "status",
          "argsHash",
          "approvalId",
          "durationMs",
          "previousHash",
          "hash",
        ];
        const quote = (value: unknown) => {
          let text = String(value ?? "");
          if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
          return `"${text.replaceAll('"', '""')}"`;
        };
        const body = [
          columns.map(quote).join(","),
          ...rows.map((raw) => {
            const row = raw as Record<string, unknown>;
            const event = JSON.parse(String(row["payload"])) as Record<
              string,
              unknown
            >;
            return columns
              .map((name) => quote(row[name] ?? event[name]))
              .join(",");
          }),
        ].join("\r\n");
        return new Response(body, {
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Disposition": "attachment; filename=toolyard-audit.csv",
          },
        });
      }
      return Response.json(rows, {
        headers: {
          "Cache-Control": "no-store",
          "Content-Disposition": "attachment; filename=toolyard-audit.json",
        },
      });
    }
    after = result.next;
  }
  return Response.json(
    { error: "export_too_large_use_paged_api" },
    { status: 413 },
  );
}
