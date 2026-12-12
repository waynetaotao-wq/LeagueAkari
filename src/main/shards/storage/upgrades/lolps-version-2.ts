import type { QueryRunner } from 'typeorm'

/** Only ambiguous LP readings need these local candidate IDs and end times.
 * A nullable column keeps every v1 row valid and avoids copying the table. */
export async function lolpsV2_RankLogCandidates(queryRunner: QueryRunner) {
  await queryRunner.query('ALTER TABLE "RankLogEntries" ADD COLUMN "pendingGames" text')
}
