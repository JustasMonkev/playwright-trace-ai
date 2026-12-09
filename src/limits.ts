const KiB = 1024;
const MiB = KiB * KiB;

const freeze = <T extends Record<string, number>>(limits: T): Readonly<{ [K in keyof T]: number }> =>
  Object.freeze(limits);

export const ARCHIVE_DEFAULTS = freeze({
  max_archives: 16,
  max_archive_bytes: 256 * MiB,
  max_entries: 10_000,
  max_total_uncompressed_bytes: 512 * MiB,
  max_entry_bytes: 64 * MiB,
  max_compression_ratio: 200,
  max_record_bytes: 2 * MiB,
  max_records: 250_000,
  max_source_bytes: 512 * KiB,
  max_retained_snapshot_bytes: 16 * MiB,
});

export const RETRIEVAL_DEFAULTS = freeze({
  max_files: 24,
  max_characters: 60_000,
  max_tokens: 20_000,
  max_file_bytes: 512 * KiB,
  max_characters_per_file: 12_000,
  max_import_depth: 5,
  max_imports_per_file: 128,
});

export const EVIDENCE_DEFAULTS = freeze({
  max_items: 32,
  max_characters: 18_000,
  max_tokens: 18_000,
  max_item_characters: 2_400,
});

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export type ArchiveLimits = Mutable<typeof ARCHIVE_DEFAULTS>;
export type RetrievalLimits = Mutable<typeof RETRIEVAL_DEFAULTS>;
export type EvidenceLimits = Mutable<typeof EVIDENCE_DEFAULTS>;

export type AnalysisLimits = {
  archive: ArchiveLimits;
  retrieval: RetrievalLimits;
  evidence: EvidenceLimits;
};

export function conservativeTokenCount(value: string): number {
  return Buffer.byteLength(value);
}
