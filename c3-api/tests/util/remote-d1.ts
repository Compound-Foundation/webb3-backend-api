/*
 * A D1Database for test code in Node, over a D1 database in workerd.
 *
 * The binding Miniflare hands to Node is a proxy that asks workerd for every
 * property and every call, and blocks until it answers: `prepare` and `bind`
 * are a round trip each, so seeding one registry version was over 500 of
 * them. Here a statement is built in Node, and only what runs it is sent, as
 * one request with everything it runs.
 *
 * The other end, D1_WORKER, prepares, binds and runs the statements on the
 * real binding, in one `batch` when the test calls `batch`. So the SQL, the
 * transactions, the results and D1's own errors are the real ones. Of the
 * errors, the message crosses, which is all the runtime gives of them.
 *
 * What the registry does not use is not here: `exec`, `dump`, sessions, and
 * values other than strings, finite numbers and null throw in Node.
 */
type Method = 'run' | 'all' | 'raw' | 'first';
type Value  = string | number | null;

type Request = { method: Method | 'batch', statements: { sql: string, values: Value[] }[], args: unknown[] };
type Answer  = { result: unknown } | { error: { message: string, cause?: string } };

// sends a request to the other end
type Send = (url: string, init: { method: 'POST', body: string }) => Promise<{ json(): Promise<unknown> }>;

// where the other end answers, a host no route of the worker's is on
const D1_URL = 'http://registry-test-d1.invalid/';

/*
 * The other end, as the source of a module: a worker by itself, or in front
 * of the worker under test (registry-bundle.ts). Its binding is APP_DB.
 */
const D1_WORKER = `export default {
  async fetch(request, { APP_DB }) {
    const { method, statements, args } = await request.json();
    try {
      const prepared = statements.map(({ sql, values }) => {
        const statement = APP_DB.prepare(sql);
        return values.length === 0 ? statement : statement.bind(...values);
      });
      const result = method === 'batch' ? await APP_DB.batch(prepared) : await prepared[0][method](...args);
      return Response.json({ result });
    } catch (error) {
      return Response.json({ error: { message: error.message, cause: error.cause?.message } });
    }
  },
};
`;

function valueOf(value: unknown): Value {
  if (value === null || typeof(value) === 'string' || (typeof(value) === 'number' && Number.isFinite(value))) {
    return value;
  }
  throw new Error(`D1_TYPE_ERROR: a test binds a ${typeof(value)}, ${String(value)}, which remote-d1.ts does not send`);
}

type Run = (request: Request) => Promise<unknown>;

/*
 * A property set on what Miniflare hands out is not kept, and it is not kept
 * here either: Sentry sets its own `prepare` on a database, and one kept
 * beneath a test's own wrapper would call itself without end.
 */
function keepingNothing<T extends object>(target: T): T {
  return new Proxy(target, { set: () => true });
}

type SqlStatement = {
  sql:    string,
  values: Value[],
  bind:   (...values: unknown[]) => SqlStatement,
  run:    () => Promise<unknown>,
  all:    () => Promise<unknown>,
  raw:    (...args: unknown[]) => Promise<unknown>,
  first:  (...args: unknown[]) => Promise<unknown>,
};

function statementOf(run: Run, sql: string, values: Value[] = []): SqlStatement {
  const send = (method: Method, args: unknown[] = []) => run({ method, statements: [ { sql, values } ], args });
  return keepingNothing({
    sql,
    values,
    bind:  (...bound: unknown[]) => statementOf(run, sql, bound.map(valueOf)),
    run:   () => send('run'),
    all:   () => send('all'),
    raw:   (...args: unknown[]) => send('raw', args),
    first: (...args: unknown[]) => send('first', args),
  });
}

function remoteD1(send: Send): D1Database {
  const run: Run = async request => {
    const answer = await (await send(D1_URL, { method: 'POST', body: JSON.stringify(request) })).json() as Answer;
    if ('error' in answer) {
      const { message, cause } = answer.error;
      throw new Error(message, cause === undefined ? undefined : { cause: new Error(cause) });
    }
    return answer.result;
  };
  const unsupported = (name: string) => () => { throw new Error(`D1Database.${name} is not in remote-d1.ts`); };
  return keepingNothing({
    prepare: (sql: string) => statementOf(run, sql),
    batch:   (statements: SqlStatement[]) => run({
      method: 'batch', statements: statements.map(({ sql, values }) => ({ sql, values })), args: [],
    }),
    exec:        unsupported('exec'),
    dump:        unsupported('dump'),
    withSession: unsupported('withSession'),
  }) as unknown as D1Database;
}

export { D1_URL, D1_WORKER, remoteD1 };
