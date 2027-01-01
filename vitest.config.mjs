// Only for `npx vitest run server/test/...` started from the repository root: without a config here that command would skip server/vitest.config.ts
// and, with it, the disposable-database check. The normal entry points are `npm run test -w server` and `npm run test -w client`.
export default { test: { globalSetup: ['./server/test/setup/disposable-db.global.ts'], setupFiles: ['./server/test/setup/file-database.ts'] } };
