import type { Knex } from 'knex'

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('approval_requests', (table) => {
    table.string('thumb').nullable()
  })

  const firstThumb = () =>
    knex('watchlist_items as w')
      .select('w.thumb')
      .where('w.key', knex.ref('approval_requests.content_key'))
      .whereNotNull('w.thumb')
      .whereNot('w.thumb', '')
      .orderBy('w.id')
      .limit(1)

  // SQLite before 3.52, which macOS 26 and older provide, rejects outer columns in a subquery's ORDER BY
  await knex('approval_requests')
    .whereNull('thumb')
    .update({
      thumb: knex.raw('coalesce(?, ?)', [
        firstThumb().where('w.user_id', knex.ref('approval_requests.user_id')),
        firstThumb(),
      ]),
    })
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('approval_requests', (table) => {
    table.dropColumn('thumb')
  })
}
