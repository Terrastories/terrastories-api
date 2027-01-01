import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compareOpenApi,
  contractDigest,
  gitSources,
  latestRelease,
  run,
  type Finding,
} from '../../scripts/openapi/compat.js';
import { OPENAPI_PATH } from '../../scripts/openapi/generate.js';

/**
 * #148: the released-contract compatibility check. `compareOpenApi` reads
 * two generated OpenAPI documents and sorts every difference into the
 * breaking and additive lists of docs/CONTRACTS.md ("Versioning and
 * deprecation"). A change on neither list is breaking.
 */
type Json = Record<string, any>;
type Pair = [Json, Json];

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** A closed object schema; every property is required unless `extra` says otherwise. */
const object = (properties: Json, extra: Json = {}): Json => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...extra,
});
const response = (schema: unknown): Json => ({
  description: 'OK',
  content: { 'application/json': { schema } },
});
const operation = (over: Json = {}): Json => ({
  operationId: 'get_v2_things',
  summary: 'Things',
  description: 'Things',
  tags: ['v2'],
  security: [{ cookieAuth: [] }],
  'x-registry-caller': 'Editor',
  responses: {
    '200': response({ data: { type: 'string' } }),
    '404': {
      description: 'Not Found',
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/V2Error' },
        },
      },
    },
  },
  ...over,
});
const api = (
  paths: Json,
  schemas: Json = {
    V2Error: object({ error: { type: 'string' }, code: { type: 'string' } }),
  }
): Json => ({
  openapi: '3.1.0',
  info: { title: 'Terrastories API V2', version: 'v2' },
  paths,
  components: {
    securitySchemes: {
      cookieAuth: { type: 'apiKey', in: 'cookie', name: 'ts_session' },
    },
    schemas,
  },
});
const one = (op: Json, path = '/v2/things', schemas?: Json): Json =>
  api({ [path]: { get: op } }, schemas);

/** Both documents answer `schema` on 200; the current one has `edit` applied. */
const responses = (schema: Json, edit: (schema: Json) => void): Pair => {
  const after = clone(schema);
  edit(after);
  return [
    one(operation({ responses: { '200': response(schema) } })),
    one(operation({ responses: { '200': response(after) } })),
  ];
};
/** Both documents take `schema` as the JSON request body; then `edit` is applied. */
const requests = (
  schema: Json,
  edit: (schema: Json) => void,
  schemas?: Json
): Pair => {
  const after = clone(schema);
  edit(after);
  const body = (accepted: Json): Json => ({
    requestBody: {
      required: true,
      content: { 'application/json': { schema: accepted } },
    },
  });
  return [
    one(operation(body(schema)), '/v2/things', schemas),
    one(operation(body(after)), '/v2/things', schemas),
  ];
};

const compare = ([baseline, current]: Pair): Finding[] =>
  compareOpenApi(baseline, current);
/** `B …` per breaking finding and `A …` per additive one, in a stable order. */
const changes = (documents: Pair): string[] =>
  compare(documents)
    .map(
      (finding) =>
        `${finding.kind === 'breaking' ? 'B' : 'A'} ${finding.change}`
    )
    .sort();

describe('compareOpenApi', () => {
  const released = (): Json => JSON.parse(readFileSync(OPENAPI_PATH, 'utf8'));

  it('finds nothing in an unchanged contract', () => {
    expect(compareOpenApi(released(), clone(released()))).toEqual([]);
  });

  it('leaves the transitional /explore/* adapter out of the released baseline', () => {
    const baseline = api({
      '/explore/communities': { get: operation() },
      '/v2/things': { get: operation() },
    });
    const current = clone(baseline);
    delete current.paths['/explore/communities'];
    current.paths['/explore/media/{fileId}'] = {
      get: operation({ responses: { '200': response({ type: 'integer' }) } }),
    };
    expect(compareOpenApi(baseline, current)).toEqual([]);
  });

  it('reports a removed route as breaking and a new one as additive', () => {
    const baseline = api({
      '/v2/things': { get: operation(), post: operation() },
    });
    const current = api({
      '/v2/things': { get: operation() },
      '/v2/widgets': { get: operation() },
    });
    expect(compareOpenApi(baseline, current)).toEqual([
      { kind: 'additive', at: 'GET /v2/widgets', change: 'operation added' },
      { kind: 'breaking', at: 'POST /v2/things', change: 'operation removed' },
    ]);
  });

  it('reports changed authentication, caller and session cookie as breaking', () => {
    const baseline = one(operation());
    const current = clone(baseline);
    const op = current.paths['/v2/things'].get;
    op.security = [];
    op['x-registry-caller'] = 'Super admin';
    op.operationId = 'list_v2_things';
    current.components.securitySchemes.cookieAuth.name = 'other_session';
    expect(changes([baseline, current])).toEqual([
      'B authentication requirement changed',
      'B caller changed',
      'B operationId changed',
      'B security scheme changed',
    ]);
    expect(compare([baseline, current]).map((finding) => finding.at)).toEqual([
      'GET /v2/things',
      'GET /v2/things',
      'GET /v2/things',
      'components.securitySchemes.cookieAuth',
    ]);
  });

  it('reports a removed status as breaking and a new one as additive', () => {
    const baseline = one(operation());
    const current = clone(baseline);
    delete current.paths['/v2/things'].get.responses['404'];
    current.paths['/v2/things'].get.responses['410'] = { description: 'Gone' };
    expect(changes([baseline, current])).toEqual([
      'A status 410 added',
      'B status 404 removed',
    ]);
  });

  it('reports any change to a response content type as breaking', () => {
    const bytes = operation({
      responses: {
        '200': {
          description: 'OK',
          content: {
            '*/*': { schema: { type: 'string', format: 'binary' } },
          },
        },
      },
    });
    const baseline = one(bytes);
    const added = clone(baseline);
    added.paths['/v2/things'].get.responses['200'].content['application/json'] =
      { schema: { type: 'object' } };
    expect(changes([baseline, added])).toEqual([
      'B response content type application/json added',
    ]);
    const replaced = clone(added);
    delete replaced.paths['/v2/things'].get.responses['200'].content['*/*'];
    expect(changes([added, replaced])).toEqual([
      'B response content type */* removed',
    ]);
  });

  it('response: a field may be added or become required, nothing else', () => {
    const page = object(
      {
        data: { type: 'string' },
        page: { type: 'integer' },
        total: { type: 'integer' },
      },
      { required: ['data', 'page'] }
    );
    expect(changes(responses(page, (s) => delete s.properties.page))).toEqual([
      'B response field "page" removed',
    ]);
    expect(
      changes(
        responses(page, (s) => {
          s.properties.extra = { type: 'string' };
        })
      )
    ).toEqual(['A response field "extra" added']);
    expect(changes(responses(page, (s) => (s.required = ['data'])))).toEqual([
      'B response field "page" no longer required',
    ]);
    expect(
      changes(responses(page, (s) => (s.required = ['data', 'page', 'total'])))
    ).toEqual(['A response field "total" now required']);
  });

  it('response: enum values and types may not change', () => {
    const list = {
      type: 'array',
      items: { type: 'string', enum: ['draft', 'public'] },
    };
    expect(changes(responses(list, (s) => (s.items.enum = ['draft'])))).toEqual(
      ['B enum value "public" removed']
    );
    expect(
      changes(responses(list, (s) => s.items.enum.push('archived')))
    ).toEqual(['B enum value "archived" added']);
    expect(
      changes(
        responses({ type: 'string' }, (s) => (s.type = ['string', 'null']))
      )
    ).toEqual([expect.stringMatching(/^B type changed/)]);
    // An integer is a number, but a client can depend on the exact type.
    expect(
      changes(responses({ type: 'integer' }, (s) => (s.type = 'number')))
    ).toEqual(['B type changed from "integer" to "number"']);
  });

  it('request: a field may be added as optional or become optional', () => {
    const write = object(
      { name: { type: 'string' }, note: { type: 'string' } },
      { required: ['name'] }
    );
    expect(
      changes(
        requests(write, (s) => {
          s.properties.extra = { type: 'string' };
        })
      )
    ).toEqual(['A optional request field "extra" added']);
    expect(
      changes(
        requests(write, (s) => {
          s.properties.extra = { type: 'string' };
          s.required = ['name', 'extra'];
        })
      )
    ).toEqual(['B required request field "extra" added']);
    expect(
      changes(
        requests(write, (s) => {
          delete s.properties.name;
        })
      )
    ).toEqual(['B request field "name" removed']);
    expect(
      changes(requests(write, (s) => (s.required = ['name', 'note'])))
    ).toEqual(['B field "note" now required']);
    expect(
      changes(
        requests(
          object({ name: { type: 'string' }, note: {} }),
          (s) => (s.required = ['name'])
        )
      )
    ).toEqual(['A field "note" no longer required']);
  });

  it('request and response: a required name needs no declared property', () => {
    // zod writes an enum-keyed record with `propertyNames` and no
    // `properties`: `z.record` requires every key, `z.partialRecord` none.
    const loose = {
      type: 'object',
      propertyNames: { type: 'string', enum: ['en', 'fr'] },
      additionalProperties: { type: 'string' },
    };
    const strict = { ...loose, required: ['en', 'fr'] };
    expect(changes(requests(loose, (s) => (s.required = ['en'])))).toEqual([
      'B field "en" now required',
    ]);
    expect(changes(requests(loose, (s) => Object.assign(s, strict)))).toEqual([
      'B field "en" now required',
      'B field "fr" now required',
    ]);
    expect(changes(requests(strict, (s) => (s.required = ['fr'])))).toEqual([
      'A field "en" no longer required',
    ]);
    expect(changes(responses(strict, (s) => (s.required = ['fr'])))).toEqual([
      'B response field "en" no longer required',
    ]);
    expect(changes(responses(loose, (s) => (s.required = ['en'])))).toEqual([
      'A response field "en" now required',
    ]);
    // Pairing alternatives follows the same rule.
    expect(
      changes(
        requests(
          { anyOf: [{ required: ['a'] }] },
          (s) => (s.anyOf = [{ required: ['b'] }])
        )
      )
    ).toEqual(['A anyOf alternative added', 'B anyOf alternative removed']);
    // A key that becomes a declared, optional property is no longer promised.
    expect(
      changes(
        responses(strict, (s) => {
          s.properties = { en: { type: 'string' } };
          s.required = ['fr'];
        })
      )
    ).toEqual([
      'A response field "en" added',
      'B response field "en" no longer required',
    ]);
  });

  it('request: validation may widen', () => {
    const create = object({
      title: { type: 'string', minLength: 1, maxLength: 100 },
      count: { type: 'integer', minimum: 0, maximum: 100 },
      role: { type: 'string', enum: ['viewer', 'editor'] },
      slug: { type: 'string', pattern: '^[a-z]+$' },
      email: { type: 'string', format: 'email' },
    });
    expect(
      changes(requests(create, (s) => (s.properties.title.maxLength = 200)))
    ).toEqual(['A validation widened: maxLength 100 -> 200']);
    const widened: Array<[string, (schema: Json) => void]> = [
      ['minLength', (s) => (s.properties.title.minLength = 0)],
      ['maximum', (s) => (s.properties.count.maximum = 200)],
      ['minimum', (s) => (s.properties.count.minimum = -1)],
      ['enum', (s) => s.properties.role.enum.push('admin')],
      ['pattern', (s) => delete s.properties.slug.pattern],
      ['format', (s) => delete s.properties.email.format],
      ['type', (s) => (s.properties.title.type = ['string', 'null'])],
      ['integer to number', (s) => (s.properties.count.type = 'number')],
    ];
    for (const [label, edit] of widened)
      expect(changes(requests(create, edit)), label).toEqual([
        expect.stringMatching(/^A /),
      ]);
    expect(
      changes(requests(create, (s) => delete s.properties.title.maxLength))
    ).toEqual(['A maxLength removed: 100']);
    expect(
      changes(requests(create, (s) => delete s.properties.title.minLength))
    ).toEqual(['A minLength removed: 1']);
    expect(
      changes(
        requests(
          object({ name: { type: 'string' } }, { minProperties: 1 }),
          (s) => delete s.minProperties
        )
      )
    ).toEqual(['A minProperties removed: 1']);
    expect(
      changes(requests(create, (s) => (s.properties.count.minimum = undefined)))
    ).toEqual(['A minimum removed: 0']);
    expect(
      changes(requests(create, (s) => delete s.properties.count.minimum))
    ).toEqual(['A minimum removed: 0']);
    expect(
      changes(
        requests({ type: 'integer', exclusiveMinimum: 0 }, (s) => {
          delete s.exclusiveMinimum;
          s.minimum = 0;
        })
      )
    ).toEqual(['A validation widened: minimum 0 (exclusive) -> 0']);
  });

  it('request: validation may not narrow', () => {
    const create = object(
      {
        title: { type: 'string', minLength: 1, maxLength: 100 },
        count: { type: 'integer', minimum: 0, maximum: 100 },
        role: { type: 'string', enum: ['viewer', 'editor'] },
        slug: { type: 'string' },
        email: { type: 'string' },
      },
      { required: ['title', 'count', 'role', 'email'] }
    );
    const narrowed: Array<[string, (schema: Json) => void]> = [
      ['maxLength', (s) => (s.properties.title.maxLength = 50)],
      ['minLength', (s) => (s.properties.title.minLength = 2)],
      ['maximum', (s) => (s.properties.count.maximum = 50)],
      ['minimum', (s) => (s.properties.count.minimum = 1)],
      ['enum', (s) => (s.properties.role.enum = ['viewer'])],
      ['pattern', (s) => (s.properties.slug.pattern = '^[a-z]+$')],
      ['format', (s) => (s.properties.email.format = 'email')],
      ['type', (s) => (s.properties.title.type = 'integer')],
      ['required', (s) => s.required.push('slug')],
    ];
    for (const [label, edit] of narrowed)
      expect(changes(requests(create, edit)), label).toEqual([
        expect.stringMatching(/^B /),
      ]);
    expect(
      changes(
        requests({ type: 'integer', minimum: 0 }, (s) => {
          delete s.minimum;
          s.exclusiveMinimum = 0;
        })
      )
    ).toEqual(['B validation narrowed: minimum 0 -> 0 (exclusive)']);
    // A lower bound that is new narrows too.
    expect(
      changes(
        requests(object({ note: { type: 'string' } }), (s) => {
          s.properties.note.minLength = 1;
        })
      )
    ).toEqual(['B minLength added: 1']);
    // `integer` is inside `number`; the other way round narrows.
    expect(
      changes(
        requests(object({ count: { type: 'number' } }), (s) => {
          s.properties.count.type = 'integer';
        })
      )
    ).toEqual(['B type changed from "number" to "integer"']);
  });

  it('request: a field may become nullable, whichever way the schema says it', () => {
    const email = { type: 'string', format: 'email', maxLength: 254 };
    // zod writes a nullable constrained string as a union, not a type list.
    expect(
      changes(
        requests(object({ email }), (s) => {
          s.properties.email = { anyOf: [email, { type: 'null' }] };
          s.required = [];
        })
      )
    ).toEqual([
      'A anyOf alternative added',
      'A field "email" no longer required',
    ]);
    expect(
      changes(
        requests(object({ email }), (s) => {
          s.properties.email.type = ['string', 'null'];
        })
      )
    ).toEqual(['A type widened from "string" to ["string","null"]']);
    // A union written back as one plain schema changes nothing.
    const union = { anyOf: [{ type: 'string' }, { type: 'integer' }] };
    expect(
      changes(
        requests(object({ value: union }), (s) => {
          s.properties.value = { type: ['string', 'integer'] };
        })
      )
    ).toEqual([]);
    // A union with no alternative that accepts the whole released schema is
    // not a widening.
    const narrowed = compare(
      requests(object({ value: { type: 'string' } }), (s) => {
        s.properties.value = { anyOf: [{ type: 'string', maxLength: 5 }] };
      })
    ).filter((finding) => finding.kind === 'breaking');
    expect(narrowed.map((finding) => finding.change)).toEqual(['anyOf added']);
  });

  it('additional properties and array items follow the same rule', () => {
    const loose = { type: 'object', properties: { name: { type: 'string' } } };
    const closed = object({ name: { type: 'string' } });
    expect(
      changes(requests(closed, (s) => delete s.additionalProperties))
    ).toEqual(['A additional properties allowed']);
    expect(
      changes(requests(loose, (s) => (s.additionalProperties = false)))
    ).toEqual(['B additional properties no longer allowed']);
    expect(
      changes(responses(closed, (s) => delete s.additionalProperties))
    ).toEqual([expect.stringMatching(/^B additionalProperties changed/)]);
    const tags = {
      type: 'array',
      items: { type: 'string', maxLength: 5 },
      minItems: 1,
      maxItems: 5,
    };
    const widened: Array<[string, (schema: Json) => void]> = [
      ['item', (s) => (s.items.maxLength = 10)],
      ['minItems', (s) => (s.minItems = 0)],
      ['maxItems', (s) => (s.maxItems = 10)],
    ];
    for (const [label, edit] of widened)
      expect(changes(requests(tags, edit)), label).toEqual([
        expect.stringMatching(/^A /),
      ]);
    const narrowed: Array<[string, (schema: Json) => void]> = [
      ['item', (s) => (s.items.maxLength = 3)],
      ['minItems', (s) => (s.minItems = 2)],
      ['maxItems', (s) => (s.maxItems = 3)],
    ];
    for (const [label, edit] of narrowed)
      expect(changes(requests(tags, edit)), label).toEqual([
        expect.stringMatching(/^B /),
      ]);
    expect(changes(responses(tags, (s) => (s.items.maxLength = 3)))).toEqual([
      expect.stringMatching(/^B /),
    ]);
    expect(
      changes(
        requests({ type: 'array' }, (s) => (s.items = { type: 'string' }))
      )
    ).toEqual(['B item validation added']);
    expect(changes(requests(tags, (s) => delete s.items))).toEqual([
      'A item validation removed',
    ]);
    expect(changes(requests(tags, (s) => delete s.maxItems))).toEqual([
      'A maxItems removed: 5',
    ]);
    expect(changes(requests(tags, (s) => delete s.minItems))).toEqual([
      'A minItems removed: 1',
    ]);
    const point = {
      type: 'array',
      prefixItems: [{ type: 'number' }, { type: 'number' }],
      items: false,
      minItems: 2,
      maxItems: 2,
    };
    expect(
      changes(
        requests(
          point,
          (s) =>
            (s.prefixItems = [
              { type: 'number' },
              { type: 'number' },
              { type: 'number' },
            ])
        )
      )
    ).toEqual([expect.stringMatching(/^B tuple/)]);
  });

  it('request: an alternative may be added but not removed', () => {
    const union = {
      anyOf: [{ type: 'string', maxLength: 5 }, { type: 'integer' }],
    };
    expect(changes(requests(union, (s) => s.anyOf.pop()))).toEqual([
      'B anyOf alternative removed',
    ]);
    expect(
      changes(requests(union, (s) => s.anyOf.push({ type: 'boolean' })))
    ).toEqual(['A anyOf alternative added']);
    // What is left is `{}`, which zod also writes for a custom check.
    expect(changes(requests(union, (s) => delete s.anyOf))).toEqual([
      expect.stringMatching(/^B nothing left of the schema/),
    ]);
    expect(
      changes(
        requests({ type: 'string' }, (s) => (s.anyOf = [{ type: 'string' }]))
      )
    ).toEqual(['B anyOf added']);
    // A kept alternative follows the widening rule of any other schema.
    expect(
      changes(requests(union, (s) => (s.anyOf[0].maxLength = 50)))
    ).toEqual(['A validation widened: maxLength 5 -> 50']);
    // A narrowed alternative is no longer the alternative that was released.
    expect(changes(requests(union, (s) => (s.anyOf[0].maxLength = 3)))).toEqual(
      ['A anyOf alternative added', 'B anyOf alternative removed']
    );
    expect(
      changes(
        requests({ oneOf: [{ type: 'string' }, { type: 'integer' }] }, (s) =>
          s.oneOf.pop()
        )
      )
    ).toEqual(['B oneOf alternative removed']);
    // A union that was only reordered is the same union.
    const overlapping = [{ type: 'string', maxLength: 5 }, { type: 'string' }];
    expect(
      changes(requests({ anyOf: overlapping }, (s) => s.anyOf.reverse()))
    ).toEqual([]);
    expect(
      changes(requests({ oneOf: overlapping }, (s) => s.oneOf.reverse()))
    ).toEqual([]);
  });

  it('request: a schema that became empty cannot be judged', () => {
    const write = object({ on: { type: 'string' } });
    expect(
      changes(requests(write, (s) => (s.properties.on = { description: 'D' })))
    ).toEqual([expect.stringMatching(/^B nothing left of the schema/)]);
    const text = { type: 'string' };
    const nullable = { anyOf: [text, { type: 'null' }] };
    const released = object({
      nullable,
      defaulted: { default: null, type: ['boolean', 'null'] },
      list: { type: 'array', items: text },
      record: { type: 'object', additionalProperties: text },
    });
    const became = (name: string, schema: Json) =>
      changes(requests(released, (s) => (s.properties[name] = schema)));
    for (const [name, schema] of [
      ['nullable', {}],
      ['nullable', { default: null }],
      ['defaulted', { default: null }],
      ['list', { type: 'array', items: {} }],
      ['record', { type: 'object', additionalProperties: {} }],
    ] as const)
      expect(became(name, schema), `${name} ${JSON.stringify(schema)}`).toEqual(
        [expect.stringMatching(/^B /)]
      );
  });

  it('request: a new field is held to what extra properties accepted', () => {
    const open = object({}, { additionalProperties: { type: 'string' } });
    const add = (schema: Json) =>
      changes(requests(open, (s) => (s.properties.count = schema)));
    expect(add({ type: 'number' })).toEqual([
      'A optional request field "count" added',
      'B type changed from "string" to "number"',
    ]);
    expect(add({ type: 'string' })).toEqual([
      'A optional request field "count" added',
    ]);
  });

  it('request: an empty additionalProperties schema is the same as none', () => {
    const write = object({ name: { type: 'string' } });
    delete write.additionalProperties;
    expect(
      changes(requests(write, (s) => (s.additionalProperties = {})))
    ).toEqual([]);
  });

  it('request: a oneOf alternative is added only apart from the others', () => {
    // `oneOf` refuses a value that two alternatives take.
    expect(
      changes(
        requests({ oneOf: [{ type: 'integer' }] }, (s) =>
          s.oneOf.push({ type: 'number' })
        )
      )
    ).toEqual(['B oneOf alternative added that meets another']);
    // zod writes a discriminated union this way.
    const variant = (kind: string) =>
      object({
        kind: { type: 'string', const: kind },
        name: { type: 'string' },
      });
    expect(
      changes(
        requests({ oneOf: [variant('a'), variant('b')] }, (s) =>
          s.oneOf.push(variant('c'))
        )
      )
    ).toEqual(['A oneOf alternative added']);
    expect(
      changes(
        requests({ oneOf: [variant('a'), variant('b')] }, (s) => {
          s.oneOf[0].properties.extra = { type: 'string' };
        })
      )
    ).toEqual(['A optional request field "extra" added']);
    // A kept alternative that now meets another is no widening.
    expect(
      changes(
        requests(
          { oneOf: [{ type: 'integer' }, { type: 'number', multipleOf: 0.5 }] },
          (s) => (s.oneOf[0].type = 'number')
        )
      )
    ).toEqual([
      'A type widened from "integer" to "number"',
      'B oneOf alternative now meets another',
    ]);
    // The same for a schema that becomes `oneOf`: the plain schema must
    // meet one alternative only.
    expect(
      changes(
        requests({ type: 'integer' }, (s) => {
          s.oneOf = [{ type: 'integer' }, { type: 'number' }];
          delete s.type;
        })
      )
    ).toEqual(['A type removed: ["integer"]', 'B oneOf added']);
    expect(
      changes(
        requests({ type: 'integer' }, (s) => {
          s.oneOf = [{ type: 'integer' }, { type: 'string' }];
          delete s.type;
        })
      )
    ).toEqual(['A oneOf alternative added']);
    // `anyOf` takes a value that one alternative takes, so there an
    // alternative that meets another is a widening.
    expect(
      changes(
        requests({ anyOf: [{ type: 'integer' }] }, (s) =>
          s.anyOf.push({ type: 'number' })
        )
      )
    ).toEqual(['A anyOf alternative added']);
  });

  it('response: an alternative may not change', () => {
    const union = {
      anyOf: [object({ name: { type: 'string' } }), { type: 'integer' }],
    };
    expect(
      changes(responses(union, (s) => s.anyOf.push({ type: 'boolean' })))
    ).toEqual(['B anyOf alternative added or changed']);
    expect(changes(responses(union, (s) => s.anyOf.pop()))).toEqual([
      'B anyOf alternative removed',
    ]);
    expect(changes(responses(union, (s) => delete s.anyOf))).toEqual([
      'B anyOf removed',
    ]);
    // A union that was only reordered is the same union.
    expect(changes(responses(union, (s) => s.anyOf.reverse()))).toEqual([]);
    // A new optional field inside a kept alternative is still additive.
    expect(
      changes(
        responses(union, (s) => {
          s.anyOf[0].properties.extra = { type: 'string' };
        })
      )
    ).toEqual(['A response field "extra" added']);
  });

  it('allOf: a request constraint may be removed, never added', () => {
    const a = object({ name: { type: 'string' } });
    const b = object({ page: { type: 'integer' } });
    const both = { allOf: [a, b] };
    expect(changes(requests(both, (s) => s.allOf.pop()))).toEqual([
      'A allOf constraint removed',
    ]);
    expect(
      changes(
        requests(both, (s) => s.allOf.push(object({ tag: { type: 'string' } })))
      )
    ).toEqual(['B allOf constraint added']);
    expect(changes(responses(both, (s) => s.allOf.pop()))).toEqual([
      'B allOf constraint removed',
    ]);
    expect(
      changes(responses(both, (s) => s.allOf.push({ type: 'object' })))
    ).toEqual(['B allOf constraint added or changed']);
  });

  it('request body: it may become optional, never required', () => {
    const body = (required: boolean): Json => ({
      requestBody: {
        required,
        content: {
          'application/json': { schema: object({ name: { type: 'string' } }) },
        },
      },
    });
    expect(changes([one(operation()), one(operation(body(false)))])).toEqual([
      'A optional request body added',
    ]);
    expect(changes([one(operation()), one(operation(body(true)))])).toEqual([
      'B request body added and required',
    ]);
    expect(changes([one(operation(body(false))), one(operation())])).toEqual([
      'B request body removed',
    ]);
    expect(
      changes([one(operation(body(false))), one(operation(body(true)))])
    ).toEqual(['B request body became required']);
    expect(
      changes([one(operation(body(true))), one(operation(body(false)))])
    ).toEqual(['A request body no longer required']);
    const forms = (types: string[]): Json => ({
      requestBody: {
        required: true,
        content: Object.fromEntries(
          types.map((type) => [
            type,
            { schema: object({ name: { type: 'string' } }) },
          ])
        ),
      },
    });
    expect(
      changes([
        one(operation(forms(['application/json']))),
        one(operation(forms(['application/json', 'multipart/form-data']))),
      ])
    ).toEqual(['A request content type multipart/form-data added']);
    expect(
      changes([
        one(operation(forms(['application/json', 'multipart/form-data']))),
        one(operation(forms(['application/json']))),
      ])
    ).toEqual(['B request content type multipart/form-data removed']);
  });

  it('parameters: an optional one may be added, nothing may narrow', () => {
    const limit = {
      name: 'limit',
      in: 'query',
      required: false,
      description: 'Page size',
      schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    };
    const search = {
      name: 'search',
      in: 'query',
      required: false,
      schema: { type: 'string' },
    };
    const q = {
      name: 'q',
      in: 'query',
      required: true,
      schema: { type: 'string' },
    };
    const query = (...parameters: Json[]): Json =>
      one(operation({ parameters }));
    const withSchema = (schema: unknown): Json =>
      one(operation({ parameters: [{ ...limit, schema }] }));
    const before = one(operation({ parameters: [limit] }));
    expect(changes([before, query(limit, q)])).toEqual([
      'B required parameter query q added',
    ]);
    expect(changes([before, query(limit, search)])).toEqual([
      'A optional parameter query search added',
    ]);
    expect(changes([before, query()])).toEqual([
      'B parameter query limit removed',
    ]);
    expect(changes([before, query({ ...limit, required: true })])).toEqual([
      'B parameter query limit became required',
    ]);
    expect(
      changes([query({ ...limit, required: true }), query(limit)])
    ).toEqual(['A parameter query limit no longer required']);
    expect(
      changes([before, withSchema({ ...limit.schema, default: 50 })])
    ).toEqual(['B default changed: 20 -> 50']);
    expect(
      changes([before, withSchema({ ...limit.schema, maximum: 50 })])
    ).toEqual(['B validation narrowed: maximum 100 -> 50']);
    expect(
      changes([before, withSchema({ ...limit.schema, maximum: 200 })])
    ).toEqual(['A validation widened: maximum 100 -> 200']);
    expect(compare([before, query(limit, search)])[0]?.at).toBe(
      'GET /v2/things parameter query search'
    );
    // A parameter that loses its schema accepts more than before.
    expect(changes([before, withSchema(true)])).toEqual([
      expect.stringMatching(/^A schema changed from .* to true$/),
    ]);
    expect(changes([withSchema(true), before])).toEqual([
      expect.stringMatching(/^B schema changed from true to /),
    ]);
  });

  it('a response schema may not be replaced by `true`, or come from it', () => {
    const answered = (schema: unknown) =>
      one(operation({ responses: { '200': response(schema) } }));
    expect(changes([answered({ type: 'string' }), answered(true)])).toEqual([
      'B schema changed from {"type":"string"} to true',
    ]);
    expect(changes([answered(true), answered({ type: 'string' })])).toEqual([
      expect.stringMatching(/^B schema changed from true to /),
    ]);
  });

  it('multipart: a part may take more content types, never fewer', () => {
    const form = (media: string[]): Json => ({
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: object({ file: { type: 'string' } }),
            encoding: {
              file: { contentType: 'text/csv, application/csv' },
              media: { contentType: media.join(', ') },
            },
          },
        },
      },
    });
    expect(
      changes([
        one(operation(form(['image/png']))),
        one(operation(form(['image/png', 'image/jpeg']))),
      ])
    ).toEqual(['A part media now takes image/jpeg']);
    expect(
      changes([
        one(operation(form(['image/png', 'image/jpeg']))),
        one(operation(form(['image/jpeg']))),
      ])
    ).toEqual(['B part media no longer takes image/png']);
    expect(
      changes([one(operation(form(['image/png']))), one(operation(form([])))])
    ).toEqual(['B part media no longer takes image/png']);
  });

  it('multipart: an entry for a released part is breaking, for a new one additive', () => {
    const text = { type: 'string' };
    const form = (encoding: Json, properties: Json): Json => ({
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: object(properties, { required: ['file'] }),
            encoding,
          },
        },
      },
    });
    const parts = {
      file: { type: 'string', format: 'binary' },
      mappings: text,
    };
    const released = one(
      operation(form({ file: { contentType: 'text/csv' } }, parts))
    );
    // A part with no entry is sent as the default content type of its
    // schema. The new entry does not say that clients may keep sending it.
    expect(
      changes([
        released,
        one(
          operation(
            form(
              {
                file: { contentType: 'text/csv' },
                mappings: { contentType: 'application/json' },
              },
              parts
            )
          )
        ),
      ])
    ).toEqual([
      'B part mappings now takes application/json instead of its default content type',
    ]);
    expect(
      changes([
        released,
        one(
          operation(
            form(
              {
                file: { contentType: 'text/csv' },
                note: { contentType: 'text/plain' },
              },
              { ...parts, note: text }
            )
          )
        ),
      ])
    ).toEqual([
      'A optional request field "note" added',
      'A part note now takes text/plain',
    ]);
    // The generated document has such a part: the mappings of an import.
    const baseline = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8'));
    const current = clone(baseline);
    current.paths['/v2/imports/preview'].post.requestBody.content[
      'multipart/form-data'
    ].encoding.mappings = { contentType: 'application/json' };
    expect(
      compareOpenApi(baseline, current).filter((f) => f.kind === 'breaking')
    ).toEqual([
      {
        kind: 'breaking',
        at: 'POST /v2/imports/preview requestBody multipart/form-data part mappings',
        change:
          'part mappings now takes application/json instead of its default content type',
      },
    ]);
  });

  it('follows a $ref into the shared error schema', () => {
    const baseline = one(operation());
    const removed = clone(baseline);
    removed.components.schemas.V2Error = object({ error: { type: 'string' } });
    expect(compareOpenApi(baseline, removed)).toEqual([
      {
        kind: 'breaking',
        at: 'GET /v2/things 404 application/json',
        change: 'response field "code" removed',
      },
    ]);
    const added = clone(baseline);
    added.components.schemas.V2Error = object({
      error: { type: 'string' },
      code: { type: 'string' },
      details: { type: 'object' },
    });
    expect(changes([baseline, added])).toEqual([
      'A response field "details" added',
    ]);
  });

  it('reports a reference that cannot be resolved', () => {
    const baseline = one(operation());
    const current = clone(baseline);
    current.paths['/v2/things'].get.responses['404'].content[
      'application/json'
    ].schema = { $ref: '#/components/schemas/Missing' };
    expect(compareOpenApi(baseline, current)).toEqual([
      {
        kind: 'breaking',
        at: 'GET /v2/things 404 application/json',
        change: expect.stringMatching(/reference/),
      },
    ]);
  });

  it('leaves the examples of a parameter alone, not how it is sent', () => {
    const limit = { name: 'limit', in: 'query', schema: { type: 'integer' } };
    const query = (extra: Json): Json =>
      one(operation({ parameters: [{ ...limit, ...extra }] }));
    expect(
      changes([
        query({ example: 5 }),
        query({ examples: { few: { value: 10 } } }),
      ])
    ).toEqual([]);
    expect(changes([query({}), query({ explode: false })])).toEqual([
      'B parameter explode changed',
    ]);
  });

  it('reports a reference it does not follow, in a parameter, a body or a response', () => {
    // The same reference in both documents can name a changed definition.
    const baseline = one(
      operation({
        parameters: [{ $ref: '#/components/parameters/Limit' }],
        requestBody: { $ref: '#/components/requestBodies/Thing' },
        responses: { '200': { $ref: '#/components/responses/Thing' } },
      })
    );
    baseline.components.securitySchemes.cookieAuth = {
      $ref: '#/components/securitySchemes/Cookie',
    };
    const current = clone(baseline);
    expect(changes([baseline, current])).toEqual([
      'B unsupported reference #/components/parameters/Limit',
      'B unsupported reference #/components/requestBodies/Thing',
      'B unsupported reference #/components/responses/Thing',
      'B unsupported reference #/components/securitySchemes/Cookie',
    ]);
    expect(compare([baseline, current]).map((finding) => finding.at)).toEqual([
      'GET /v2/things',
      'GET /v2/things',
      'GET /v2/things',
      'components.securitySchemes.cookieAuth',
    ]);
  });

  it('reports keywords beside a $ref, which it does not apply', () => {
    const schemas = {
      V2Error: object({ error: { type: 'string' }, code: { type: 'string' } }),
      Name: { type: 'string' },
    };
    const ref = { $ref: '#/components/schemas/Name' };
    expect(changes(requests(ref, (s) => (s.maxLength = 5), schemas))).toEqual([
      'B unsupported reference #/components/schemas/Name with maxLength beside it',
    ]);
    // Text beside it changes no contract.
    expect(
      changes(requests(ref, (s) => (s.description = 'A name'), schemas))
    ).toEqual([]);
  });

  it('ignores descriptions and a deprecation marker', () => {
    const baseline = one(
      operation({
        parameters: [
          {
            name: 'x',
            in: 'query',
            required: false,
            description: 'x',
            schema: { type: 'string' },
          },
        ],
      })
    );
    const current = clone(baseline);
    const op = current.paths['/v2/things'].get;
    op.summary = 'Changed';
    op.description = 'Changed';
    op.tags = ['other'];
    op.deprecated = true;
    op.parameters[0].description = 'Changed';
    op.responses['200'].description = 'Changed';
    const schema = op.responses['200'].content['application/json'].schema;
    schema.description = 'Changed';
    schema.title = 'Things';
    schema.examples = [{ data: 'x' }];
    current.info.title = 'Changed';
    expect(compareOpenApi(baseline, current)).toEqual([]);
  });

  it('treats a change on neither list as breaking', () => {
    const baseline = one(operation());
    const current = clone(baseline);
    const op = current.paths['/v2/things'].get;
    op['x-rate-limit'] = '10';
    op.responses['200'].headers = {
      'x-total': { schema: { type: 'integer' } },
    };
    op.responses['200'].content['application/json'].schema['x-order'] = 'title';
    expect(changes([baseline, current])).toEqual([
      'B response headers changed',
      'B x-order added: "title"',
      'B x-rate-limit changed',
    ]);
  });

  it('reports a field of the document, a path or a part that it does not read', () => {
    const baseline = one(operation());
    const current = clone(baseline);
    current.servers = [{ url: '/other' }];
    current.paths['/v2/things'].parameters = [
      { in: 'query', name: 'page', required: true },
    ];
    expect(changes([baseline, current])).toEqual([
      'B parameters changed',
      'B servers changed',
    ]);
    const form = (encoding: Json): Json =>
      one(
        operation({
          requestBody: {
            content: {
              'multipart/form-data': {
                schema: object({ file: { type: 'string' } }),
                encoding: { file: { contentType: 'text/csv', ...encoding } },
              },
            },
          },
        })
      );
    expect(changes([form({}), form({ explode: true })])).toEqual([
      'B part file encoding changed',
    ]);
  });

  it('request: a new field narrows an object that said it takes anything', () => {
    for (const open of [true, {}]) {
      const record = object({}, { additionalProperties: open });
      expect(
        changes(
          requests(record, (s) => (s.properties.count = { type: 'number' }))
        )
      ).toContainEqual(expect.stringMatching(/^B /));
    }
  });

  it('request: the tighter of two bounds counts', () => {
    const limits = {
      type: 'number',
      exclusiveMinimum: 0,
      exclusiveMaximum: 99,
    };
    const to = (extra: Json, from: Json = {}) =>
      changes(requests({ ...limits, ...from }, (s) => Object.assign(s, extra)));
    expect(to({ minimum: 10 })).toEqual([
      'B validation narrowed: minimum 0 (exclusive) -> 10',
    ]);
    expect(to({ minimum: 20 }, { minimum: 10 })).toEqual([
      'B validation narrowed: minimum 10 -> 20',
    ]);
    expect(to({ maximum: 50 })).toEqual([
      'B validation narrowed: maximum 99 (exclusive) -> 50',
    ]);
    expect(to({ minimum: 0 })).toEqual([]);
  });

  it('multipart: an entry without a content type says nothing about it', () => {
    const form = (encoding: Json) =>
      one(
        operation({
          requestBody: {
            content: {
              'multipart/form-data': {
                schema: object({ note: { type: 'string' } }),
                encoding,
              },
            },
          },
        })
      );
    const octets = { contentType: 'application/octet-stream' };
    expect(changes([form({ note: {} }), form({ note: octets })])).toEqual([
      expect.stringMatching(/^B part note now takes application\/octet-stream/),
    ]);
    expect(changes([form({ note: octets }), form({ note: {} })])).toEqual([
      'B part note no longer takes application/octet-stream',
    ]);
    expect(changes([form({}), form({ note: {} })])).toEqual([]);
    expect(changes([form({}), form({ note: { explode: true } })])).toEqual([
      'B part note encoding changed',
    ]);
  });

  it('leaves examples and other plain values alone', () => {
    const plain = one(
      operation({
        responses: {
          200: {
            description: 'OK',
            content: {
              'application/json': {
                schema: object({ default: { type: 'string' } }),
              },
            },
          },
        },
      })
    );
    const current = clone(plain);
    const media =
      current.paths['/v2/things'].get.responses['200'].content[
        'application/json'
      ];
    media.example = { default: 'a' };
    media.schema.examples = [{ $ref: 'customer-123' }];
    expect(changes([plain, current])).toEqual([]);
    // A field called `default` is still a schema.
    media.schema.properties.default = { type: 'number' };
    expect(changes([plain, current])).toEqual([
      expect.stringMatching(/^B type changed/),
    ]);
  });

  it('request: a file that became a text is breaking, an integer bound is a number', () => {
    const upload = { type: 'string', format: 'binary' };
    expect(changes(requests(upload, (s) => delete s.format))).toEqual([
      'B format removed: "binary"',
    ]);
    const coded = { type: 'string', contentEncoding: 'base64' };
    expect(changes(requests(coded, (s) => delete s.contentEncoding))).toEqual([
      'B contentEncoding removed: "base64"',
    ]);
    const positive = { type: 'integer', exclusiveMinimum: 0 };
    const from = (minimum: number) =>
      changes(
        requests(positive, (s) => {
          delete s.exclusiveMinimum;
          s.minimum = minimum;
        })
      );
    expect(from(1)).toEqual([]);
    expect(from(2)).toEqual([expect.stringMatching(/^B validation narrowed/)]);
  });

  it('oneOf: a null and a changed response alternative can meet another', () => {
    const kind = (value: string) =>
      object(
        { kind: { type: 'string', const: value } },
        { required: ['kind'], type: ['object', 'null'] }
      );
    expect(
      changes(requests({ oneOf: [kind('a')] }, (s) => s.oneOf.push(kind('b'))))
    ).toContainEqual(expect.stringMatching(/^B /));

    const text = { type: 'string' };
    const answers = (first: Json) =>
      one(
        operation({
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      object(first, { required: ['x'] }),
                      object({ x: text, y: text }, { required: ['x', 'y'] }),
                    ],
                  },
                },
              },
            },
          },
        })
      );
    expect(
      changes([answers({ x: text }), answers({ x: text, y: text })])
    ).toContainEqual('B oneOf alternative now meets another');

    // An overlap that was there does not hide a new one.
    const three = (first: Json) => {
      const document = answers(first);
      const media =
        document.paths['/v2/things'].get.responses['200'].content[
          'application/json'
        ];
      media.schema.oneOf.push(
        object({ x: text, z: text }, { required: ['x'] })
      );
      return document;
    };
    expect(
      changes([three({ x: text }), three({ x: text, y: text })])
    ).toContainEqual('B oneOf alternative now meets another');
  });

  it('a field added to the shared error is additive in the real document', () => {
    const baseline = released();
    const current = clone(baseline);
    current.components.schemas.V2Error.properties.requestId = {
      type: 'string',
    };
    const findings = compareOpenApi(baseline, current);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.filter(({ kind }) => kind === 'breaking')).toEqual([]);
  });

  it('response: a new field is held to what extra properties were', () => {
    const map = (properties: Json) =>
      one(
        operation({
          responses: {
            200: {
              description: 'OK',
              content: {
                'application/json': {
                  schema: object(properties, {
                    additionalProperties: { type: 'string' },
                  }),
                },
              },
            },
          },
        })
      );
    expect(changes([map({}), map({ count: { type: 'number' } })])).toEqual([
      'A response field "count" added',
      'B type changed from "string" to "number"',
    ]);
    expect(changes([map({}), map({ count: { type: 'string' } })])).toEqual([
      'A response field "count" added',
    ]);
  });

  it('finds breaking changes in the generated document', () => {
    const baseline = released();
    const current = clone(baseline);
    delete current.paths['/v2/places/{id}'].get;
    current.paths['/v2/stories'].get.security = [];
    expect(
      compareOpenApi(baseline, current).filter((f) => f.kind === 'breaking')
    ).toEqual([
      {
        kind: 'breaking',
        at: 'GET /v2/places/{id}',
        change: 'operation removed',
      },
      {
        kind: 'breaking',
        at: 'GET /v2/stories',
        change: 'authentication requirement changed',
      },
    ]);
  });
});

describe('openapi:compat', () => {
  const before = JSON.stringify(one(operation()));
  const after = JSON.stringify(one(operation(), '/v2/widgets'));
  const invoke = (
    argv: string[],
    sources: { baseline: () => string; current: () => string }
  ) => {
    const lines: string[] = [];
    const code = run(argv, sources, (line: string) => lines.push(line));
    return { code, lines };
  };
  const documents = (baseline: string, current: string) => ({
    baseline: () => baseline,
    current: () => current,
  });

  it('prints the usage and exits 2 without a baseline', () => {
    expect(invoke([], documents(before, after))).toEqual({
      code: 2,
      lines: [expect.stringMatching(/^usage: npm run openapi:compat/)],
    });
    expect(invoke(['--bse', 'x'], documents(before, after)).code).toBe(2);
  });

  it('exits 1 and names every breaking change', () => {
    expect(invoke(['--baseline', 'v2.0.0'], documents(before, after))).toEqual({
      code: 1,
      lines: [
        'breaking  GET /v2/things: operation removed',
        'additive  GET /v2/widgets: operation added',
        'openapi compat: breaking=1 additive=1',
      ],
    });
  });

  it('exits 0 when nothing is breaking', () => {
    const grown = JSON.stringify(
      api({
        '/v2/things': { get: operation() },
        '/v2/widgets': { get: operation() },
      })
    );
    expect(invoke(['--baseline', 'v2.0.0'], documents(before, grown))).toEqual({
      code: 0,
      lines: [
        'additive  GET /v2/widgets: operation added',
        'openapi compat: breaking=0 additive=1',
      ],
    });
    expect(
      invoke(['--baseline', 'v2.0.0'], documents(before, before)).lines
    ).toEqual(['openapi compat: breaking=0 additive=0']);
  });

  it('exits 2 when a document cannot be read or is not a document', () => {
    const unreadable = {
      baseline: () => {
        throw new Error('git show failed');
      },
      current: () => after,
    };
    expect(invoke(['--baseline', 'no-such-tag'], unreadable)).toEqual({
      code: 2,
      lines: [expect.stringMatching(/could not be read/)],
    });
    expect(invoke(['--baseline', 'x'], documents('not json', after)).code).toBe(
      2
    );
    expect(
      invoke(['--baseline', 'x'], documents(before, '{"paths": 1}')).code
    ).toBe(2);
  });
});

describe('openapi:compat --latest-release', () => {
  const before = JSON.stringify(one(operation()));
  const after = JSON.stringify(one(operation(), '/v2/widgets'));
  const entry = {
    release: 'v2.1.0',
    at: 'GET /v2/things',
    change: 'operation removed',
    contract: contractDigest('GET /v2/things', JSON.parse(after)),
    approval: 'https://github.com/Terrastories/terrastories-api/issues/1',
  };
  const check = (approvals: unknown, tags = ['v2.0.0', 'v2.1.0']) => {
    const lines: string[] = [];
    const refs: string[] = [];
    const code = run(
      ['--latest-release'],
      {
        baseline: (ref) => (refs.push(ref), before),
        current: () => after,
        tags: () => tags,
        approvals: () => JSON.stringify(approvals),
      },
      (line: string) => lines.push(line)
    );
    return { code, lines, refs };
  };

  it('takes the highest V2 release tag, by number', () => {
    expect(
      latestRelease([
        'v2.9.0',
        'v2.10.0',
        'v2.10.1-rc.1',
        'v3.0.0',
        'archive/v2.99.0',
      ])
    ).toBe('v2.10.0');
    expect(check([]).refs).toEqual(['refs/tags/v2.1.0']);
  });

  it('passes before the first release', () => {
    expect(check([], ['archive/branch-x']).code).toBe(0);
  });

  it('refuses a breaking change that is not approved for this release', () => {
    expect(check([]).code).toBe(1);
    for (const other of [
      { release: 'v2.0.0' },
      { at: 'GET /v2/other' },
      { change: 'caller changed' },
      { contract: '0'.repeat(64) },
    ])
      expect(check([{ ...entry, ...other }]).code).toBe(1);
  });

  it('accepts an approved one and prints where it was approved', () => {
    const { code, lines } = check([entry]);
    expect(code).toBe(0);
    expect(lines).toContain(
      `approved  GET /v2/things: operation removed (${entry.approval})`
    );
    expect(lines.at(-1)).toBe(
      'openapi compat: breaking=0 additive=1 approved=1'
    );
  });

  it('approves the operation as it is, not a later change of the same sort', () => {
    const attempt = (to: Json, approvals: unknown[]) => {
      const lines: string[] = [];
      const from = {
        'x-registry-caller': 'super_admin',
        ...body({ type: 'string', maxLength: 254 }, { type: 'integer' }),
      };
      const code = run(
        ['--latest-release'],
        {
          baseline: () => JSON.stringify(one(operation(from))),
          current: () => JSON.stringify(one(operation({ ...from, ...to }))),
          tags: () => ['v2.0.0'],
          approvals: () => JSON.stringify(approvals),
        },
        (line: string) => lines.push(line)
      );
      // The check prints the entries to add.
      const wanted = lines
        .filter((line) => line.startsWith('{'))
        .map((line) => ({ ...JSON.parse(line), approval: entry.approval }));
      return { code, wanted };
    };
    const body = (...anyOf: Json[]) => ({
      requestBody: { content: { 'application/json': { schema: { anyOf } } } },
    });
    const cut = (maxLength: number) =>
      body({ type: 'string', maxLength }, { type: 'integer' });
    for (const [approved, later] of [
      [{ 'x-registry-caller': 'own-admin' }, { 'x-registry-caller': 'nobody' }],
      [cut(200), cut(10)],
      [body({ type: 'integer' }), body({ type: 'boolean' })],
    ] as Json[][]) {
      const { code, wanted } = attempt(approved, []);
      expect(code).toBe(1);
      expect(attempt(approved, wanted).code).toBe(0);
      expect(attempt(later, wanted).code).toBe(1);
    }
  });

  it('digests a component that it does not read, and one scheme alone', () => {
    const at = 'GET /v2/things';
    const using = (response: Json): Json => ({
      ...one(
        operation({ responses: { 200: { $ref: '#/components/responses/T' } } })
      ),
      components: {
        responses: { T: response },
        securitySchemes: { a: { type: 'http' }, b: response },
      },
    });
    const [old, now] = [using({ x: 1 }), using({ x: 2 })];
    expect(contractDigest('/v2/things', old)).not.toBe(
      contractDigest('/v2/things', now)
    );
    const scheme = (name: string, document: Json) =>
      contractDigest(`components.securitySchemes.${name}`, document);
    expect(scheme('a', old)).toBe(scheme('a', now));
    expect(scheme('b', old)).not.toBe(scheme('b', now));
    const unresolved = (response: Json) => {
      const document = using(response);
      document.paths['/v2/things'].get.x = { $ref: '#/components/responses/T' };
      return contractDigest(at, document);
    };
    expect(unresolved({ x: 1 })).not.toBe(unresolved({ x: 2 }));
  });

  it('exits 2 when the approvals or the tags cannot be trusted', () => {
    expect(check([{ ...entry, approval: 'yes' }]).code).toBe(2);
    expect(check({}).code).toBe(2);
    const sources = {
      baseline: () => before,
      current: () => before,
      approvals: () => '[]',
      tags: () => {
        throw new Error('shallow clone');
      },
    };
    expect(run(['--latest-release'], sources, () => {})).toBe(2);
    expect(
      run(['--latest-release', '--baseline', 'x'], sources, () => {})
    ).toBe(2);
  });

  it('has a valid list of approvals in the repository', () => {
    expect(
      run(['--latest-release'], { ...gitSources(), tags: () => [] }, () => {})
    ).toBe(0);
  });
});

describe('gitSources', () => {
  it('reads the baseline from a git ref or from a file', () => {
    const sources = gitSources();
    expect(JSON.parse(sources.baseline('HEAD'))).toHaveProperty('paths');
    expect(sources.baseline(OPENAPI_PATH)).toBe(sources.current());
  });
});
