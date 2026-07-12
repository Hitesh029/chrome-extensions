import * as esbuild from 'esbuild';

esbuild.build({
  entryPoints: ['utils/exportDocx.js'],
  bundle: true,
  format: 'esm',
  outfile: 'utils/exportDocx.bundle.js',
  define: {
    'process.env.NODE_ENV': '"production"'
  },
  alias: {
    'buffer': 'buffer' // This will use the buffer npm package we just installed
  }
}).then(() => {
  console.log('Build succeeded');
}).catch((e) => {
  console.error('Build failed', e);
  process.exit(1);
});
