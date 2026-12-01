export function devOptions(args) {
  const [mode, flag, file, ...extra] = args;
  if (
    !['memory', 'docker'].includes(mode) ||
    extra.length ||
    (flag && flag !== '--seed') ||
    file?.startsWith('--')
  )
    throw new Error(
      'Use npm run dev [-- --seed [profile.json]] or npm run dev:docker-db [-- --seed [profile.json]].',
    );
  return { mode, ...(flag ? { seedFile: file || '.dev-seed.json' } : {}) };
}
