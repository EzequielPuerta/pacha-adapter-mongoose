import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import type { Mongoose } from 'mongoose';
import { describe, expect, it } from 'vitest';
import {
	datetime,
	defineSchema,
	json,
	real,
	StorageError,
	text
} from '@pacha-cms/core/collections';
import { collectionConformance } from '@pacha-cms/core/testing';
import { MongooseCollection, mongooseCollections } from '../src/mongoose.js';

const uri = process.env.PACHA_TEST_MONGO_URI;

async function connect() {
	const connection = new mongoose.Mongoose();
	await connection.connect(uri!, { dbName: `pacha_${randomUUID().replaceAll('-', '')}` });
	return {
		connection,
		cleanup: async () => {
			await connection.connection.dropDatabase();
			await connection.disconnect();
		}
	};
}

const schema = defineSchema({
	id: text(),
	n: real({ optional: true }),
	owner: text({ optional: true }),
	tags: json<string[]>({ optional: true })
});
type Row = { id: string; n?: number; owner?: string; tags?: string[] };

(uri ? describe : describe.skip)('mongoose collection', () => {
	collectionConformance('mongoose', async (options) => {
		const { connection, cleanup } = await connect();
		return { store: new MongooseCollection(connection, 'items', options), cleanup };
	});

	describe('MongooseCollection specifics', () => {
		const withConnection = async (run: (connection: Mongoose) => Promise<void>) => {
			const { connection, cleanup } = await connect();
			try {
				await run(connection);
			} finally {
				await cleanup();
			}
		};

		describe('a key called something else', () => {
			const legacy = defineSchema({ id: text(), title: text() });

			it('keeps it in a field of that name under a unique index, and leaves `_id` to Mongo', async () => {
				await withConnection(async (connection) => {
					const c = new MongooseCollection<{ id: string; title: string }>(connection, 'notes', {
						schema: legacy,
						key: 'codigo'
					});
					await c.put({ id: 'a', title: 'A' });
					const raw = await connection.connection.collection('notes').find().toArray();
					expect(raw).toHaveLength(1);
					expect(raw[0]).toMatchObject({ codigo: 'a', title: 'A' });
					expect(raw[0]).not.toHaveProperty('id');
					expect(String(raw[0]._id)).toMatch(/^[0-9a-f]{24}$/); // an ObjectId, Mongo's own
					await c.put({ id: 'a', title: 'A2' }); // replaced, not duplicated, and `_id` is the same document's
					expect(await connection.connection.collection('notes').countDocuments()).toBe(1);
					expect((await connection.connection.collection('notes').find().toArray())[0]._id).toEqual(
						raw[0]._id
					);
				});
			});

			it('reads documents somebody else wrote with that field, and its escape hatch answers with `id`', async () => {
				await withConnection(async (connection) => {
					await connection.connection
						.collection('notes')
						.insertOne({ codigo: 'x1', title: 'viejo' });
					const c = new MongooseCollection<{ id: string; title: string }>(connection, 'notes', {
						schema: legacy,
						key: 'codigo'
					});
					expect(await c.get('x1')).toEqual({ id: 'x1', title: 'viejo' });
					expect(await c.findNative({ title: 'viejo' })).toEqual([{ id: 'x1', title: 'viejo' }]);
				});
			});

			it('`_id` as the key is Mongo’s own, the same as the default', async () => {
				await withConnection(async (connection) => {
					const c = new MongooseCollection<{ id: string; title: string }>(connection, 'notes', {
						schema: legacy,
						key: '_id'
					});
					await c.put({ id: 'a', title: 'A' });
					expect(await connection.connection.collection('notes').find().toArray()).toEqual([
						{ _id: 'a', title: 'A' }
					]);
					expect(await c.get('a')).toEqual({ id: 'a', title: 'A' });
				});
			});
		});

		it('reports a lost connection as a StorageError with the driver error as cause', async () => {
			const connection = new mongoose.Mongoose();
			connection.set('bufferCommands', false);
			await connection.connect(uri!, { dbName: `pacha_${randomUUID().replaceAll('-', '')}` });
			const c = new MongooseCollection<Row>(connection, 'items', { schema });
			await connection.connection.dropDatabase();
			await connection.disconnect();
			const error = await c.get('a').catch((e) => e);
			expect(error).toBeInstanceOf(StorageError);
			expect(error.cause).toBeInstanceOf(Error);
		});

		it('waits for `ready` before every operation, so a connection that opens lazily is opened first', () =>
			withConnection(async (connection) => {
				const events: string[] = [];
				const factory = mongooseCollections(connection, {
					ready: async () => void events.push('ready')
				});
				const c = factory('lazy', { schema });
				await c.put({ id: 'a' });
				await c.get('a');
				await c.find();
				expect(events).toEqual(['ready', 'ready', 'ready']);
			}));

		it('stores a datetime as a native Mongo date, so Mongo itself can sort, index and expire on it', () =>
			withConnection(async (connection) => {
				const c = new MongooseCollection<{ id: string; at: Date }>(connection, 'events', {
					schema: defineSchema({ id: text(), at: datetime() })
				});
				await c.put({ id: 'a', at: new Date('2026-12-05T10:00:00.123Z') });
				const raw = await connection.connection
					.db!.collection('events')
					.findOne({ _id: 'a' as never });
				expect(raw!.at).toBeInstanceOf(Date);
				expect((await c.get('a'))!.at).toEqual(new Date('2026-12-05T10:00:00.123Z'));
			}));

		it('stores the id as _id in a collection named prefix + name', () =>
			withConnection(async (connection) => {
				const c = new MongooseCollection<Row>(connection, 'items', { schema, prefix: 'cms_' });
				await c.put({ id: 'a', n: 1 });
				const raw = await connection.connection
					.db!.collection('cms_items')
					.findOne({ _id: 'a' as never });
				expect(raw).toMatchObject({ _id: 'a', n: 1 });
				expect(raw).not.toHaveProperty('id');
			}));

		it('creates real indexes: unique ones are unique and partial, plain ones are plain', () =>
			withConnection(async (connection) => {
				const c = new MongooseCollection<Row>(connection, 'items', {
					schema,
					indexes: [
						{ fields: ['owner'], unique: true },
						{ fields: ['n'] },
						{ fields: ['owner', 'n'] }
					]
				});
				await c.put({ id: 'a', owner: 'u' }); // waits for the indexes
				const indexes = await c.native.collection.indexes();
				const byKey = (key: object) =>
					indexes.find((i) => JSON.stringify(i.key) === JSON.stringify(key));
				expect(byKey({ owner: 1 })).toMatchObject({ unique: true });
				expect(byKey({ owner: 1 })).toHaveProperty('partialFilterExpression');
				expect(byKey({ n: 1 })?.unique).toBeUndefined();
				expect(byKey({ owner: 1, n: 1 })?.unique).toBeUndefined();
			}));

		it('a model is created once per name, so two collections over the same name share their data', () =>
			withConnection(async (connection) => {
				const first = new MongooseCollection<Row>(connection, 'items', { schema });
				const second = new MongooseCollection<Row>(connection, 'items', { schema });
				await first.put({ id: 'a' });
				expect(await second.get('a')).toEqual({ id: 'a' });
				expect(second.native).toBe(first.native);
			}));

		it('modelPrefix keeps the models of two plugins apart even when the collection names match', () =>
			withConnection(async (connection) => {
				const a = mongooseCollections(connection, { prefix: 'a_', modelPrefix: 'A' })('items', {
					schema
				});
				const b = mongooseCollections(connection, { prefix: 'b_', modelPrefix: 'B' })('items', {
					schema
				});
				await a.put({ id: '1' });
				expect(await b.get('1')).toBeNull();
			}));

		it('findNative runs your own Mongo filter, with sort and limit', () =>
			withConnection(async (connection) => {
				const c = new MongooseCollection<Row>(connection, 'items', { schema });
				for (const n of [1, 5, 9]) await c.put({ id: String(n), n, tags: n > 3 ? ['big'] : [] });
				expect(
					(await c.findNative({ n: { $gt: 3 } }, { sort: { n: -1 }, limit: 1 })).map((r) => r.id)
				).toEqual(['9']);
				expect((await c.findNative({ tags: 'big' }, { sort: { n: 1 } })).map((r) => r.id)).toEqual([
					'5',
					'9'
				]);
			}));

		it('native exposes the model, for aggregations pacha does not model', () =>
			withConnection(async (connection) => {
				const c = new MongooseCollection<Row>(connection, 'items', { schema });
				for (const n of [1, 2, 3]) await c.put({ id: String(n), n, owner: n === 3 ? 'u2' : 'u1' });
				const totals = await c.native.aggregate([
					{ $group: { _id: '$owner', total: { $sum: '$n' } } },
					{ $sort: { _id: 1 } }
				]);
				expect(totals).toEqual([
					{ _id: 'u1', total: 3 },
					{ _id: 'u2', total: 3 }
				]);
			}));

		it('the factory merges per-collection options with the factory ones', () =>
			withConnection(async (connection) => {
				const c = mongooseCollections(connection, { prefix: 'x_' })('items', {
					schema,
					indexes: [{ fields: ['owner'], unique: true }]
				});
				await c.put({ id: 'a', owner: 'u' });
				await expect(c.put({ id: 'b', owner: 'u' })).rejects.toThrow(/Unique constraint/);
				expect(
					(await connection.connection.db!.listCollections().toArray()).map((x) => x.name)
				).toContain('x_items');
			}));
	});
});
