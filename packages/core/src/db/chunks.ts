import type { Chunk } from "../search/chunk.ts";
import { toIndexedText } from "../search/terms.ts";
import type { Database } from "./sqlite.ts";
import { toVectorBlob, toVectorRowId } from "./vector.ts";

export interface PendingChunk {
  id: number;
  contentHash: string;
  /** What the embedder gets: the context, then the source text. */
  input: string;
}

export type ChunkStore = ReturnType<typeof createChunkStore>;

export function createChunkStore(db: Database) {
  const selectOfFile = db.prepare(
    "SELECT id, content_hash FROM chunks WHERE file_id = ? ORDER BY id",
  );
  const insert = db.prepare(
    `INSERT INTO chunks (file_id, symbol_id, kind, name, start_line, end_line, content_hash,
                         context, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
  );
  const insertTerms = db.prepare(
    "INSERT INTO chunks_fts (rowid, name, path, body) VALUES (?, ?, ?, ?)",
  );
  const move = db.prepare(
    "UPDATE chunks SET symbol_id = ?, kind = ?, name = ?, start_line = ?, end_line = ? WHERE id = ?",
  );
  // Triggers delete the rows in chunks_fts and chunks_vec.
  const remove = db.prepare("DELETE FROM chunks WHERE id = ?");

  return {
    /**
     * Replaces the chunks of a file. A chunk with the same content keeps its row, and with it its
     * embedding, even if it moved to other lines. `symbolIds` are in the order of the symbols that the
     * chunks were made from.
     */
    replace(
      fileId: number,
      path: string,
      chunks: readonly Chunk[],
      symbolIds: readonly number[],
    ): void {
      const reusable = new Map<string, number[]>();
      for (const row of selectOfFile.all(fileId)) {
        const contentHash = String(row["content_hash"]);
        const ids = reusable.get(contentHash) ?? [];
        ids.push(Number(row["id"]));
        reusable.set(contentHash, ids);
      }

      for (const chunk of chunks) {
        const { kind, name, startLine, endLine, contentHash, context, text } = chunk;
        const symbolId = chunk.symbolIndex === null ? null : (symbolIds[chunk.symbolIndex] ?? null);
        const known = reusable.get(contentHash)?.shift();
        if (known !== undefined) {
          move.run(symbolId, kind, name, startLine, endLine, known);
          continue;
        }
        const row = insert.get(
          fileId,
          symbolId,
          kind,
          name,
          startLine,
          endLine,
          contentHash,
          context,
          text,
        );
        insertTerms.run(
          Number(row?.["id"]),
          toIndexedText(chunk.declares.join(" ")),
          toIndexedText(path),
          toIndexedText(text),
        );
      }
      for (const ids of reusable.values()) for (const id of ids) remove.run(id);
    },
  };
}

export type EmbeddingStore = ReturnType<typeof createEmbeddingStore>;

/** Needs `sqlite-vec` and an existing `chunks_vec`. */
export function createEmbeddingStore(db: Database) {
  const selectPending = db.prepare(
    `SELECT id, content_hash, context, text FROM chunks
     WHERE embed_status = 'pending' AND id > ?
     ORDER BY id LIMIT ?`,
  );
  const insertVector = db.prepare("INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)");
  const settle = db.prepare(
    `UPDATE chunks SET embed_status = ?, embed_model = ?
     WHERE id = ? AND content_hash = ? AND embed_status = 'pending'`,
  );

  return {
    /** The next chunks without an embedding, by ascending id. */
    pending(afterId: number, limit: number): PendingChunk[] {
      return selectPending.all(afterId, limit).map((row) => ({
        id: Number(row["id"]),
        contentHash: String(row["content_hash"]),
        input: `${String(row["context"])}\n${String(row["text"])}`,
      }));
    },
    /**
     * Stores the vector of a chunk, or marks the chunk as skipped if there is none. Returns false and
     * changes nothing if the chunk is gone, has other content or was embedded in the meantime.
     */
    settle(chunk: PendingChunk, model: string, vector: Float32Array | null): boolean {
      const status = vector === null ? "skipped" : "done";
      if (settle.run(status, model, chunk.id, chunk.contentHash).changes === 0) return false;
      if (vector !== null) insertVector.run(toVectorRowId(chunk.id), toVectorBlob(vector));
      return true;
    },
  };
}

export function countPendingChunks(db: Database): number {
  const row = db.prepare("SELECT count(*) AS n FROM chunks WHERE embed_status = 'pending'").get();
  return Number(row?.["n"]);
}
