import { it, expect } from 'vitest';
import { bundleWorkerModuleInputs } from '../helpers/worker-runtime.js';

it('excludes dotenv from the Workers bundle', async () => {
  const { inputs } = await bundleWorkerModuleInputs(
    `import worker from './src/worker.js'; export default worker;`
  );
  expect(inputs).toContain('src/shared/config/index.ts');
  expect(inputs.filter((input) => /(^|\/)dotenv\//.test(input))).toEqual([]);
});
