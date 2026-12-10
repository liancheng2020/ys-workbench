import { defineConfig } from 'tsdown'

/** Build the Loader entry so the package needs no private chunks. */
export default defineConfig([{
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'] as const,
  platform: 'node' as const,
  target: 'es2024' as const,
  fixedExtension: false,
  dts: false,
  clean: false,
}])
