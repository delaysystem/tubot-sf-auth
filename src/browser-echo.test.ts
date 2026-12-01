import { describe, expect, it } from "bun:test";
import { discoverBrowserTurns, vfBootstrapDeployment } from "./browser-echo";

const initFor = (esw: string) =>
  `<script>function initEmbeddedMessaging(){try{embeddedservice_bootstrap.init(\n` +
  `\t\t'00Dxx0000000000',\n\t\t'${esw}',\n\t\t'https://example.my.site.com/ESWTest',\n` +
  `\t\t{\n\t\t\tscrt2URL: 'https://example.my.salesforce-scrt.com'\n\t\t}\n\t);}};</script>`;

describe("vfBootstrapDeployment", () => {
  it("parses the deployment from a multiline bootstrap init", () => {
    expect(vfBootstrapDeployment(initFor("Nu_Message_Channel_TuBot"))).toBe(
      "Nu_Message_Channel_TuBot",
    );
  });
  it("strips a namespace prefix from the esw name", () => {
    expect(vfBootstrapDeployment(initFor("tubot__Nu_Message_Web"))).toBe("Nu_Message_Web");
  });
  it("returns null when no init call is present", () => {
    expect(vfBootstrapDeployment("<apex:page><body>no bootstrap</body></apex:page>")).toBeNull();
  });
});

const REF = "a".repeat(64);
const scope: any = { teamId: "t", orgId: "o", channelId: "0Mj000000000000" };
const config: any = { apiVersion: "v68.0", visitorField: "Proxy_Echo_Visitor_Ref__c" };
const jsonRes = (body: unknown, ok = true) =>
  ({ ok, json: async () => body }) as unknown as Response;
const convRow = (conv: string, refValue: string | null = null) => ({
  Id: "0Mw000000000000",
  Status: "Waiting",
  Conversation: { ConversationIdentifier: conv },
  Proxy_Echo_Visitor_Ref__c: refValue,
});

describe("discoverBrowserTurns", () => {
  it("fires bound + unbound lookups concurrently", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const seen: string[] = [];
    const read = async (path: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seen.push(path);
      await new Promise((d) => setTimeout(d, 5));
      inFlight -= 1;
      return jsonRes({ records: [] });
    };
    const out = await discoverBrowserTurns(read, scope, config, { reference: REF, sinceMs: Date.now() });
    expect(out).toEqual({ conversationId: null, entries: [] });
    expect(seen.filter((p) => p.includes("/query?")).length).toBe(2);
    expect(maxInFlight).toBe(2);
  });

  it("prefers the bound reference match over unbound recency", async () => {
    const boundConv = crypto.randomUUID();
    const unboundConv = crypto.randomUUID();
    const msg = crypto.randomUUID();
    const read = async (path: string) => {
      if (path.includes("/query?") && path.includes(REF)) return jsonRes({ records: [convRow(boundConv, REF)] });
      if (path.includes("/query?")) return jsonRes({ records: [convRow(unboundConv, null)] });
      return jsonRes({ conversationEntries: [{ identifier: msg, messageText: "hi", sender: { role: "EndUser" }, clientTimestamp: Date.now() }] });
    };
    const out = await discoverBrowserTurns(read, scope, config, { reference: REF, sinceMs: Date.now() });
    expect(out.conversationId).toBe(boundConv);
    expect(out.entries.map((e) => e.messageId)).toEqual([msg]);
  });

  it("adopts the unbound candidate only with entries", async () => {
    const unboundConv = crypto.randomUUID();
    const read = async (path: string) => {
      if (path.includes("/query?") && path.includes(REF)) return jsonRes({ records: [] });
      if (path.includes("/query?")) return jsonRes({ records: [convRow(unboundConv, null)] });
      return jsonRes({ conversationEntries: [] });
    };
    const empty = await discoverBrowserTurns(read, scope, config, { reference: REF, sinceMs: Date.now() });
    expect(empty).toEqual({ conversationId: null, entries: [] });
  });

  it("keeps the pinned fast path and ended handling", async () => {
    const conv = crypto.randomUUID();
    const msg = crypto.randomUUID();
    const calls: string[] = [];
    const read = async (path: string) => {
      calls.push(path);
      if (path.includes("/query?")) return jsonRes({ records: [convRow(conv, REF)] });
      return jsonRes({ conversationEntries: [{ identifier: msg, messageText: "hi", sender: { role: "EndUser" }, clientTimestamp: Date.now() }] });
    };
    const out = await discoverBrowserTurns(read, scope, config, { reference: REF, conversationId: conv });
    expect(out.conversationId).toBe(conv);
    expect(calls.filter((p) => p.includes("/query?")).length).toBe(1);
  });
});

describe("verifyBrowserTurn knownEntries pass-through", () => {
  const { verifyBrowserTurn } = require("./browser-echo") as typeof import("./browser-echo");
  const msg = crypto.randomUUID();
  const conv = crypto.randomUUID();
  const boundSession = () => jsonRes({ records: [{ Id: "0Mw000000000000", MessagingEndUserId: "0Sg000000000000", Proxy_Echo_Visitor_Ref__c: REF }] });
  const liveEntries = (text: string) =>
    jsonRes({ conversationEntries: [{ identifier: msg, messageText: text, sender: { role: "EndUser" } }] });

  it("skips the duplicate entries fetch on (messageId,text) match", async () => {
    const paths: string[] = [];
    const read = async (path: string) => {
      paths.push(path);
      if (path.includes("/query?")) return boundSession();
      return liveEntries("hi");
    };
    const out = await verifyBrowserTurn(read, scope, config, {
      reference: REF, conversationId: conv, messageId: msg, text: "hi",
      knownEntries: [{ messageId: msg, text: "hi", timestamp: Date.now() }],
    });
    expect(out).toEqual({ ok: true, code: "verified" });
    expect(paths.filter((p) => p.includes("/entries?")).length).toBe(0);
    expect(paths.filter((p) => p.includes("/query?")).length).toBe(1);
  });

  it("falls back to the live fetch on miss or drift, mismatch still fails", async () => {
    const paths: string[] = [];
    const read = async (path: string) => {
      paths.push(path);
      if (path.includes("/query?")) return boundSession();
      return liveEntries("real text");
    };
    const base = { reference: REF, conversationId: conv, messageId: msg };
    // miss: unknown messageId -> live fetch -> entry found
    const hit = await verifyBrowserTurn(read, scope, config, { ...base, text: "real text", knownEntries: [{ messageId: crypto.randomUUID(), text: "nope", timestamp: 0 }] });
    expect(hit.code).toBe("verified");
    // drift: non-array -> live fetch
    const drift = await verifyBrowserTurn(read, scope, config, { ...base, text: "real text", knownEntries: "garbage" as any });
    expect(drift.code).toBe("verified");
    // tampered text matches neither known nor live transcript
    const bad = await verifyBrowserTurn(read, scope, config, { ...base, text: "tampered", knownEntries: [{ messageId: msg, text: "real text", timestamp: 0 }] });
    expect(bad).toEqual({ ok: false, code: "transcript_mismatch" });
    expect(paths.filter((p) => p.includes("/entries?")).length).toBe(3);
  });
});

describe("verifyBrowserTurn self-bind multi-row", () => {
  const { verifyBrowserTurn } = require("./browser-echo") as typeof import("./browser-echo");
  const conv = crypto.randomUUID();
  const msg = crypto.randomUUID();
  const sessRow = (id: string, endUser: string, created: string, ref: string | null = null) => ({
    Id: id, Status: "Waiting", MessagingEndUserId: endUser, CreatedDate: created,
    Proxy_Echo_Visitor_Ref__c: ref,
  });
  const harness = (rows: any[]) => {
    let patched = false;
    const writes: string[] = [];
    const read = async (path: string) => {
      if (path.includes("/entries?")) {
        return jsonRes({ conversationEntries: [{ identifier: msg, messageText: "hi", sender: { role: "EndUser" } }] });
      }
      if (path.includes(REF)) return jsonRes({ records: patched ? [rows[rows.length - 1]] : [] });
      return jsonRes({ records: rows });
    };
    const write = async (path: string) => {
      writes.push(path);
      patched = true;
      return { ok: true, json: async () => ({}) } as unknown as Response;
    };
    return { read, write, writes };
  };
  const turn = { reference: REF, conversationId: conv, messageId: msg, text: "hi" };

  it("binds the newest live row when every row shares the end user (reconnect churn)", async () => {
    const rows = [
      sessRow("0Mw000000000001", "0PA000000000001", "2026-11-29T07:36:24.000+0000"),
      sessRow("0Mw000000000002", "0PA000000000001", "2026-11-29T07:36:56.000+0000"),
    ];
    const { read, write, writes } = harness(rows);
    const out = await verifyBrowserTurn(read, scope, config, turn, write);
    expect(out.code).toBe("verified");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("0Mw000000000002");
  });

  it("still refuses when live rows belong to different parties (handoff pairs)", async () => {
    const rows = [
      sessRow("0Mw000000000001", "0PA000000000001", "2026-11-29T07:36:24.000+0000"),
      sessRow("0Mw000000000002", "0PA000000000002", "2026-11-29T07:36:56.000+0000"),
    ];
    const { read, write, writes } = harness(rows);
    const out = await verifyBrowserTurn(read, scope, config, turn, write);
    expect(out).toEqual({ ok: false, code: "binding_absent" });
    expect(writes).toHaveLength(0);
  });

  it("keeps single-row self-bind working", async () => {
    const rows = [sessRow("0Mw000000000001", "0PA000000000001", "2026-11-29T07:36:24.000+0000")];
    const patchedRows = () => rows;
    let patched = false;
    const writes: string[] = [];
    const read = async (path: string) => {
      if (path.includes("/entries?")) {
        return jsonRes({ conversationEntries: [{ identifier: msg, messageText: "hi", sender: { role: "EndUser" } }] });
      }
      if (path.includes(REF)) return jsonRes({ records: patched ? patchedRows() : [] });
      return jsonRes({ records: patchedRows() });
    };
    const write = async (path: string) => {
      writes.push(path);
      patched = true;
      return { ok: true, json: async () => ({}) } as unknown as Response;
    };
    const out = await verifyBrowserTurn(read, scope, config, turn, write);
    expect(out.code).toBe("verified");
    expect(writes).toHaveLength(1);
  });
});
