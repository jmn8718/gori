// The README's minimal integration, used by the kit's own tests.
import { defineIntegration } from '../../src/index.js';
import { getThing } from './acme-api.js';

export default defineIntegration({
  id: 'acme',
  contract: 1,
  kind: 'platform_key',
  name: { en: 'Acme', ko: '애크미' },
  credentials: ['apiKey'],
  tools: [
    {
      id: 'acme.get_thing',
      access: 'read',
      title: 'Acme thing',
      summary: 'Read one thing.',
      description: '물건 하나를 조회합니다.',
      input: {
        type: 'object',
        properties: { id: { type: 'string', minLength: 1 } },
        required: ['id'],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
      },
      parse: (input) =>
        typeof input.id === 'string' && input.id ? { id: input.id } : null,
      run: ({ input, secrets, fetch }) =>
        getThing(input.id, secrets.apiKey, fetch),
    },
  ],
});
