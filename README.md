# @pacha-cms/adapter-mongoose

[![npm](https://img.shields.io/npm/v/@pacha-cms/adapter-mongoose?label=npm&logo=npm&logoColor=white)](https://www.npmjs.com/package/@pacha-cms/adapter-mongoose)
[![GitHub release (latest by date)](https://img.shields.io/github/v/release/EzequielPuerta/pacha-adapter-mongoose?label=Latest%20Release&display_name=tag&logo=github&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-mongoose/releases/latest)
![GitHub License](https://img.shields.io/github/license/EzequielPuerta/pacha-adapter-mongoose?label=License&logo=github&logoColor=white)
[![CI](https://img.shields.io/github/actions/workflow/status/EzequielPuerta/pacha-adapter-mongoose/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-mongoose/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/EzequielPuerta/pacha-adapter-mongoose/codeql.yml?branch=main&label=CodeQL&logo=github&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-mongoose/actions/workflows/codeql.yml)

MongoDB storage for [pacha](https://github.com/EzequielPuerta/pacha), through [Mongoose](https://mongoosejs.com): collections are Mongo collections of documents, with real indexes and unique constraints. It uses the Mongoose instance you already have, so your app and pacha share one connection and one copy of Mongoose.

## Install

```bash
pnpm add @pacha-cms/core @pacha-cms/adapter-mongoose mongoose
```

## Usage

```ts
import mongoose from 'mongoose';
import { mongooseCollections } from '@pacha-cms/adapter-mongoose';

await mongoose.connect(process.env.MONGODB_URI!);
const collections = mongooseCollections(mongoose);     // optional: { prefix: 'cms_', modelPrefix: 'Cms' }

createPacha({ plugins: [khipu, harawi], collections, blobs });   // each plugin asks it for the collections it needs
```

- **Documents:** each entity is one document, with `id` stored as `_id`. The collection is named `<prefix><name>` (for example `khipu_datasets`).
- **Indexes:** the ones a plugin declares are built with `createIndex`, lazily, right before the first write to each collection. A unique index is partial: entities that lack the field do not take part in it, so they never clash with each other.
- **Atomic uniqueness:** a duplicate `insert` or `put` throws `UniqueViolationError`, so "one account per email" holds under concurrency.
- **Dates:** a `datetime()` field is stored as a native BSON date, so Mongo itself can sort, index and expire on it, and you get a `Date` back.
- **Validation:** writes are checked against the plugin's schema, as in every pacha adapter. A key set to `undefined` is not stored (the driver would save it as `null`).
- **Models:** one Mongoose model per collection name, created once. `modelPrefix` keeps the models of different plugins apart when names could clash.

## Your own queries

The collection exposes the engine, for what pacha does not model. These are not portable by design:

```ts
import { MongooseCollection } from '@pacha-cms/adapter-mongoose';

const posts = new MongooseCollection<Post>(mongoose, 'posts', { schema: postSchema });

// entities back, from a Mongo filter (with `id` already converted from `_id`)
const popular = await posts.findNative({ views: { $gt: 1000 } }, { sort: { views: -1 }, limit: 10 });

// the Mongoose model, for aggregations, $text, geo…
await posts.native.aggregate([{ $group: { _id: '$author', total: { $sum: '$views' } } }]);
```

See pacha's [storage guide](https://github.com/EzequielPuerta/pacha/blob/main/docs/storage.md#when-you-need-the-engine-itself) for the comparison between `native` and `findNative`.

## Connecting lazily

If your app connects to Mongo on first use, pass `ready`: it is awaited before every operation, and a failure to connect becomes a `StorageError`.

```ts
const collections = mongooseCollections(mongoose, { modelPrefix: 'App', ready: () => connectDb(env.MONGODB_URI) });
```

(`native` and `findNative` do not wait for it: they are yours.)

## Adopting an existing collection

A collection that already exists with its own shape cannot be used as is: pacha writes the collections its systems ask for, with the shape of their schema. Copy the data once into the collection the plugin expects (for chakana's users there is a migration guide in its repository), and keep the old one until nothing reads it.

## A key called something else

By default the key is Mongo's own `_id`. If the host gives it another name (`createPacha({ keys: { notes: 'codigo' } })`), it is stored in a field of that name, under a unique index (that is what makes `insert` refuse an id that exists), and `_id` stays Mongo's own ObjectId. Documents somebody else wrote with that field are read as they are. `_id` as the name means the default.

## Tests

The adapter passes pacha's conformance suite (`@pacha-cms/core/testing`) and then tests what is specific to Mongo: the `_id` mapping, the real indexes, models, `findNative` and aggregations. They need a real MongoDB:

```bash
docker run -d --name pacha-test-mongo --ulimit nofile=65536:65536 -p 127.0.0.1:27018:27017 mongo:7
PACHA_TEST_MONGO_URI=mongodb://127.0.0.1:27018 pnpm test
docker rm -f pacha-test-mongo
```

The `--ulimit` matters: the suite creates hundreds of databases, and Mongo aborts with "too many open files" under the default limit. Without the variable, the Mongo tests are skipped.

## License

MIT © Ezequiel Puerta
