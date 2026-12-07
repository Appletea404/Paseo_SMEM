import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { candidateSchema, memoriesSchema, proposalSchema, type scopeSchema } from "../shared/contracts.ts";
import { sameContext, scopeId } from "./context.ts";
import type { z } from "zod";

type Scope = z.infer<typeof scopeSchema>;
type Proposal = z.infer<typeof proposalSchema>;
type Candidate = z.infer<typeof candidateSchema>;

export class MemoryService {
  private proposals = new Map<string, Proposal>();
  private db: DatabaseSync | undefined;

  configure(path: string, onReady?: () => void) {
    if (!isAbsolute(path)) throw new Error("An absolute database path is required.");
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS confirmations (id TEXT PRIMARY KEY, payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, source TEXT NOT NULL, confirmation_id TEXT NOT NULL)");
      onReady?.();
    } catch (error) { db.close(); throw error; }
    this.db?.close();
    this.db = db;
  }

  propose(context: Proposal["context"], source: Proposal["source"], candidates: Candidate[]) {
    if (new Set(candidates.map((c) => c.id)).size !== candidates.length) throw new Error("Duplicate candidate IDs.");
    for (const c of candidates) if (scopeId(context, c.scope.kind).id !== c.scope.id) throw new Error("Invalid scope.");
    const proposal = proposalSchema.parse({ id: randomUUID(), revision: 1, agentId: context.agentId, context, source, candidates });
    this.proposals.set(proposal.id, proposal);
    return proposal;
  }

  list(agentId: string) { return [...this.proposals.values()].filter((p) => p.agentId === agentId); }
  get(agentId: string, id: string, revision: number) {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.agentId !== agentId || proposal.revision !== revision) throw new Error("Proposal is unavailable or changed.");
    return proposal;
  }
  cancel(agentId: string, id: string, revision: number) {
    const p = this.proposals.get(id);
    if (!p || p.agentId !== agentId || p.revision !== revision) return false;
    return this.proposals.delete(id);
  }
  confirmed(agentId: string, id: string, revision: number, confirmationId: string, selected: Candidate[]) {
    if (!this.db) throw new Error("Database path has not been configured.");
    const payload = JSON.stringify({ agentId, id, revision, selected });
    const existing = this.db.prepare("SELECT payload FROM confirmations WHERE id = ?").get(confirmationId);
    if (existing) {
      if (existing.payload !== payload) throw new Error("Confirmation ID already used with different content.");
      return true;
    }
    return false;
  }
  confirm(agentId: string, id: string, revision: number, confirmationId: string, selected: Candidate[], context: Proposal["context"], evidence?: { candidateId: string; requestId: string; stage: string; fingerprint: string }[]) {
    if (this.confirmed(agentId, id, revision, confirmationId, selected)) return selected.length;
    const proposal = this.get(agentId, id, revision);
    if (!sameContext(proposal.context, context)) throw new Error("Agent context changed.");
    if (new Set(selected.map((c) => c.id)).size !== selected.length || selected.some((c) => !proposal.candidates.some((p) => p.id === c.id))) throw new Error("Invalid candidate selection.");
    for (const c of selected) if (scopeId(proposal.context, c.scope.kind).id !== c.scope.id) throw new Error("Invalid scope.");
    const db = this.db!;
    const payload = JSON.stringify({ agentId, id, revision, selected });
    const source = JSON.stringify(evidence ? { format: "paseo-smem-source", version: 2, verification: "native-question-response", context: proposal.context, locator: proposal.source.locator, evidence } : { format: "paseo-smem-source", version: 1, verification: "timeline-user-message", context: proposal.context, locator: proposal.source.locator });
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run(confirmationId, payload);
      const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
      for (const c of selected) insert.run(randomUUID(), c.text, c.scope.kind, c.scope.id, source, confirmationId);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    this.proposals.delete(id);
    return selected.length;
  }
  lookup(scopes: Scope[]) {
    if (!this.db) throw new Error("Database path has not been configured.");
    const stmt = this.db.prepare("SELECT id, text, scope_kind, scope_id, source FROM memories WHERE scope_kind = ? AND scope_id = ?");
    const found = new Map<string, unknown>();
    for (const scope of scopes) for (const row of stmt.all(scope.kind, scope.id)) found.set(String(row.id), { id: row.id, text: row.text, scope: { kind: row.scope_kind, id: row.scope_id }, source: row.source });
    return memoriesSchema.parse([...found.values()]);
  }
  startupInstructions(hostId: string) {
    if (!this.db) return undefined;
    const rows = this.db.prepare(`SELECT m.text FROM memories m JOIN confirmations c ON c.id = m.confirmation_id
      WHERE m.scope_kind = 'host' AND m.scope_id = ? AND length(trim(m.text)) BETWEEN 1 AND 800
        AND CASE WHEN json_valid(m.source) THEN json_extract(m.source, '$.verification') = 'native-question-response'
          AND json_array_length(m.source, '$.evidence') > 0 ELSE 0 END
      ORDER BY m.rowid DESC LIMIT 5`).all(hostId);
    return rows.map((r) => String(r.text));
  }
  saveAuto(hostId: string, scope: { kind: string; id: string }, kind: string, text: string, normalized: string, source: string) {
    if (!this.db) return "unavailable";
    this.db.exec(`CREATE TABLE IF NOT EXISTS auto_memories (
      host_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT NOT NULL, normalized TEXT NOT NULL, source TEXT NOT NULL,
      UNIQUE (host_id, scope_kind, scope_id, normalized))`);
    const result = this.db.prepare(`INSERT INTO auto_memories (host_id, scope_kind, scope_id, kind, text, normalized, source)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (host_id, scope_kind, scope_id, normalized) DO NOTHING`)
      .run(hostId, scope.kind, scope.id, kind, text, normalized, source);
    return result.changes ? "saved" : "duplicate";
  }
  lookupAuto(hostId: string, local: { kind: string; id: string }, query: string) {
    if (!this.db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'auto_memories'").get()) return [];
    return this.db.prepare(`SELECT text, kind, scope_kind AS scope FROM auto_memories
      WHERE host_id = ? AND ((scope_kind = ? AND scope_id = ?) OR (scope_kind = 'host' AND scope_id = ?))
        AND instr(normalized, ?) > 0
      ORDER BY (scope_kind = 'host'), rowid DESC LIMIT 5`).all(hostId, local.kind, local.id, hostId, query);
  }
  close() { this.db?.close(); }
}
