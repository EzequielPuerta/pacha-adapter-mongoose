import type { Model, Mongoose } from 'mongoose';
import {
	BaseCollection,
	cloneEntity,
	parseWhere,
	resolvePath,
	UniqueViolationError
} from '@pacha-cms/core/collections';
import type {
	CollectionFactory,
	CollectionOptions,
	EntitySchema,
	IndexDef,
	Infer,
	Query
} from '@pacha-cms/core/collections';

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Each entity is one Mongo document, in a collection named after the collection. The key is Mongo's own `_id`, unless the host called it
 * something else (`key: 'codigo'`): then it is a field of that name under a unique index, and `_id` is left to Mongo (an ObjectId).
 */
export class MongooseCollection<T extends { id: string }> extends BaseCollection<T> {
	readonly #model: Model<Doc>;
	/** Whether the key is Mongo's `_id` (the default) or a field of its own. */
	readonly #native: boolean;

	readonly #indexDefs: IndexDef[];
	#indexes?: Promise<unknown>;

	constructor(
		mongoose: Mongoose,
		name: string,
		options: CollectionOptions & {
			prefix?: string;
			modelPrefix?: string;
			ready?: () => Promise<unknown>;
		}
	) {
		super(`${options.prefix ?? ''}${name}`, options.schema, options.ready, options.key);
		this.#native = this.keyField === 'id' || this.keyField === '_id';
		const modelName = `${options.modelPrefix ?? 'Pacha'}_${name}`;
		this.#model =
			(mongoose.models[modelName] as Model<Doc> | undefined) ??
			mongoose.model<Doc>(
				modelName,
				new mongoose.Schema<Doc>(this.#native ? { _id: { type: String } } : {}, {
					strict: false,
					minimize: false,
					versionKey: false,
					collection: `${options.prefix ?? ''}${name}`
				})
			);
		// A key that is not `_id` must be unique by itself: that is what makes `insert` refuse an id that exists.
		const asked = this.storedIndexes(options);
		const onKey = (index: IndexDef) =>
			index.fields.length === 1 && index.fields[0] === this.keyField;
		this.#indexDefs = this.#native
			? asked
			: [...asked.filter((index) => !onKey(index)), { fields: [this.keyField], unique: true }];
	}

	/**
	 * Built once, lazily, right before the first write (which waits for them): nothing is left building in the background,
	 * and a collection nobody writes to costs nothing. A unique index only holds entities whose fields are all set
	 * (null and missing are left out), the same rule every adapter follows.
	 */
	#ensureIndexes() {
		this.#indexes ??= Promise.all(
			this.#indexDefs.map(({ fields, unique }) =>
				this.#model.collection.createIndex(
					Object.fromEntries(fields.map((field) => [field, 1])),
					unique
						? {
								unique: true,
								partialFilterExpression: Object.fromEntries(
									fields.map((field) => [field, { $type: ['string', 'number', 'bool'] }])
								)
							}
						: {}
				)
			)
		);
		return this.#indexes;
	}

	/** Escape hatch: the Mongoose model, for aggregations, text search, geo queries and anything else Mongo can do. */
	get native() {
		return this.#model;
	}

	/** Escape hatch: entities selected by your own Mongo filter, e.g. `findNative({ n: { $gt: 5 } }, { sort: { n: -1 }, limit: 10 })`. */
	async findNative(
		filter: Record<string, unknown>,
		options: { sort?: Record<string, 1 | -1>; limit?: number } = {}
	) {
		let cursor = this.#model.find(filter);
		if (options.sort) cursor = cursor.sort(options.sort);
		if (options.limit !== undefined) cursor = cursor.limit(options.limit);
		return (await cursor.lean()).map((doc) => this.fromStored(this.#toEntity(doc)));
	}

	protected async doGet(id: string) {
		const doc = await this.#model.findOne(this.#byKey(id)).lean();
		return doc ? this.#toEntity(doc) : null;
	}
	protected async doPut(entity: T) {
		const { [this.keyField]: id, ...rest } = cloneEntity(this.schema, entity) as Doc;
		await this.#guard(() =>
			this.#model.replaceOne(this.#byKey(id), { ...this.#byKey(id), ...rest }, { upsert: true })
		);
	}
	protected async doInsert(entity: T) {
		const { [this.keyField]: id, ...rest } = cloneEntity(this.schema, entity) as Doc;
		await this.#guard(() =>
			this.#model.collection.insertOne({ ...this.#byKey(id), ...rest } as never)
		);
	}
	async #guard(write: () => Promise<unknown>) {
		await this.#ensureIndexes();
		try {
			await write();
		} catch (error) {
			if ((error as { code?: number }).code === 11000) throw new UniqueViolationError(this.name);
			throw error;
		}
	}
	protected async doRemove(id: string) {
		return (await this.#model.deleteOne(this.#byKey(id))).deletedCount > 0;
	}
	protected async doFind(query: Query) {
		let cursor = this.#model.find(this.#filter(query.where));
		if (query.orderBy)
			cursor = cursor.sort({
				[this.#path(query.orderBy.field)]: query.orderBy.direction === 'desc' ? -1 : 1
			});
		if (query.limit !== undefined) cursor = cursor.limit(query.limit);
		return (await cursor.lean()).map((doc) => this.#toEntity(doc));
	}
	protected async doCount(where?: Query['where']) {
		return this.#model.countDocuments(this.#filter(where));
	}

	/** How a document is found by its key: Mongo's `_id`, or the field the host called it. */
	#byKey(id: string): Doc {
		return { [this.#native ? '_id' : this.keyField]: id };
	}
	#filter(where: Query['where']) {
		return Object.fromEntries(
			parseWhere(this.schema, where, this.name).map((clause) => {
				const key = this.#native && clause.path === this.keyField ? '_id' : clause.path;
				if ('equals' in clause) return [key, clause.equals];
				const { lt, lte, gt, gte, in: list } = clause.range;
				// Mongo compares only values of the operand's own type, which is the rule every adapter follows.
				const ops = { $lt: lt, $lte: lte, $gt: gt, $gte: gte, $in: list };
				return [
					key,
					Object.fromEntries(Object.entries(ops).filter(([, value]) => value !== undefined))
				];
			})
		);
	}
	/** A schema-checked path, as Mongo spells it (the key is `_id` unless it is a field of its own). */
	#path(field: string) {
		resolvePath(this.schema, field, this.name);
		return this.#native && field === this.keyField ? '_id' : field;
	}
	/** A document as a stored entity (the key under the name storage gives it). */
	#toEntity(doc: Doc): T {
		const { _id, ...rest } = doc;
		return (this.#native ? { [this.keyField]: String(_id), ...rest } : rest) as T;
	}
}

export function mongooseCollections(
	mongoose: Mongoose,
	options: { prefix?: string; modelPrefix?: string; ready?: () => Promise<unknown> } = {}
): CollectionFactory {
	return <S extends EntitySchema>(name: string, collectionOptions: CollectionOptions<S>) =>
		new MongooseCollection<Infer<S>>(mongoose, name, { ...options, ...collectionOptions });
}
