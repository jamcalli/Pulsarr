const command = process.argv[2]

if (command === 'sqlite-to-postgres') {
  const { main } = await import('../migrations/scripts/sqlite-to-postgresql.js')
  await main()
} else if (command === undefined || command === 'migrate') {
  // Migrations must finish before the server module loads, and static imports cannot be ordered
  await import('../migrations/migrate.js')
  if (command === undefined) await import('../src/server.js')
} else {
  console.error(
    `Unknown command "${command}". Use migrate or sqlite-to-postgres, or no command to start Pulsarr.`,
  )
  process.exit(1)
}

export {}
