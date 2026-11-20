import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {defineConfig, type Plugin} from 'vite';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

function disableHmrClientWsPlugin(): Plugin {
  return {
    name: 'aistudio-disable-hmr-client-ws',
    apply: 'serve',
    transform(code, id) {
      if (
        process.env.DISABLE_HMR === 'true' &&
        (id.endsWith('/dist/client/client.mjs') || id.endsWith('\\dist\\client\\client.mjs'))
      ) {
        return code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket disabled via DISABLE_HMR=true */',
        );
      }
      return null;
    },
  };
}

export default defineConfig(() => {
  const disableHmr = process.env.DISABLE_HMR === 'true';
  return {
    plugins: [react(), tailwindcss(), disableHmrClientWsPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(currentDir, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: !disableHmr,
      ws: disableHmr ? (false as const) : undefined,
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: disableHmr ? null : {},
    },
  };
});
