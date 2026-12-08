# Database

How does a `Database` transition across lifecycle states and driver outcomes?

## Reading

Each rule reads `from`, `event`, `driver`, and `kind`, concluding the next `to` state and settled `error` code across `InMemoryDriver`, `JSONDriver`, and `SQLiteDriver`.

## Axes

| column | part      | from                                                                                     |
| ------ | --------- | ---------------------------------------------------------------------------------------- |
| from   | condition | `Database` lifecycle state (`idle`, `open`, `failed`, `closed`)                          |
| event  | condition | `Database` lifecycle event (`open`, `migrate`, `import`, `transact`, `tableOp`, `close`) |
| driver | condition | Storage driver (`memory`, `json`, `sqlite`)                                              |
| kind   | condition | Event input class (`ok`, `fault`)                                                        |
| to     | outcome   | Next `Database` lifecycle state (`idle`, `open`, `failed`, `closed`)                     |
| error  | outcome   | Outcome code (`ok`, `validation`, `conflict`, `migration`, `closed`, `rollback`)         |

## Lifecycle transitions

| id          | from                   | event                                 | driver                   | kind        | to     | error      | why                                                                                                   | state | today |
| ----------- | ---------------------- | ------------------------------------- | ------------------------ | ----------- | ------ | ---------- | ----------------------------------------------------------------------------------------------------- | ----- | ----- |
| database-1  | idle                   | open                                  | memory \| json \| sqlite | ok          | open   | ok         | Opening an idle database over any driver with ok metadata moves it to open cleanly.                   | holds |       |
| database-2  | idle                   | open                                  | memory \| json \| sqlite | fault       | open   | migration  | Opening an idle database over any driver with fault metadata opens the driver before migration fails. | holds |       |
| database-3  | idle                   | migrate                               | memory \| json \| sqlite | ok          | open   | ok         | Migrating an idle database over any driver with an ok schema moves it to open.                        | holds |       |
| database-4  | idle                   | migrate                               | memory \| json \| sqlite | fault       | failed | migration  | Migrating an idle database over any driver with a faulty step moves it to failed with migration.      | holds |       |
| database-5  | idle                   | import                                | memory \| json \| sqlite | ok \| fault | idle   | ok         | Importing compatible tables into an idle database across any driver keeps it idle without fault.      | holds |       |
| database-6  | idle                   | transact                              | memory \| json \| sqlite | ok          | open   | ok         | Running an ok transaction on an idle database opens any driver lazily and commits.                    | holds |       |
| database-7  | idle                   | transact                              | memory \| json \| sqlite | fault       | open   | rollback   | Running a faulty transaction on an idle database opens any driver and settles in rollback.            | holds |       |
| database-8  | idle                   | tableOp                               | memory \| json \| sqlite | ok          | open   | ok         | Writing an ok row through tableOp on an idle database connects any driver and stays open.             | holds |       |
| database-9  | idle                   | tableOp                               | memory \| json \| sqlite | fault       | open   | validation | Writing a faulty row through tableOp on an idle database connects any driver then rejects validation. | holds |       |
| database-10 | idle \| open \| failed | close                                 | memory \| json \| sqlite | ok \| fault | closed | ok         | Closing an idle, open, or failed database over any driver reaches terminal closed cleanly.            | holds |       |
| database-11 | open                   | open                                  | memory \| json \| sqlite | ok \| fault | open   | ok         | Opening an already open database over any driver returns the settled readiness promise.               | holds |       |
| database-12 | open                   | migrate \| import                     | memory \| json \| sqlite | ok \| fault | open   | conflict   | Calling migrate or import on an open database over any driver fails with conflict and stays open.     | holds |       |
| database-13 | open                   | transact                              | memory \| json \| sqlite | ok          | open   | ok         | Running an ok transaction on an open database persists changes across any driver.                     | holds |       |
| database-14 | open                   | transact                              | memory \| json \| sqlite | fault       | open   | rollback   | Throwing a fault in an open database transaction rolls back writes across any driver.                 | holds |       |
| database-15 | open                   | tableOp                               | memory \| json \| sqlite | ok          | open   | ok         | Writing an ok row through tableOp on an open database succeeds across any driver.                     | holds |       |
| database-16 | open                   | tableOp                               | memory \| json \| sqlite | fault       | open   | validation | Writing a faulty row through tableOp on an open database rejects validation without closing.          | holds |       |
| database-17 | failed                 | open \| transact \| tableOp           | memory \| json \| sqlite | ok \| fault | failed | migration  | Calling open, transact, or tableOp on a failed database rethrows the migration fault on any driver.   | holds |       |
| database-18 | failed                 | migrate                               | memory \| json \| sqlite | ok          | open   | ok         | Retrying migrate with an ok schema on a failed database recovers any driver to open.                  | holds |       |
| database-19 | failed                 | migrate                               | memory \| json \| sqlite | fault       | failed | migration  | Retrying migrate with a faulty step on a failed database keeps any driver failed with migration.      | holds |       |
| database-20 | failed                 | import                                | memory \| json \| sqlite | ok \| fault | failed | ok         | Importing compatible tables on a failed database succeeds over any driver because ready cleared.      | holds |       |
| database-21 | closed                 | open \| import \| transact \| tableOp | memory \| json \| sqlite | ok \| fault | closed | closed     | Calling open, import, transact, or tableOp on a closed database rejects closed on any driver.         | holds |       |
| database-22 | closed                 | migrate                               | memory \| json \| sqlite | ok \| fault | closed | conflict   | Calling migrate on a closed database rejects conflict because its status is not idle on any driver.   | holds |       |
| database-23 | closed                 | close                                 | memory \| json \| sqlite | ok \| fault | closed | ok         | Closing an already closed database is idempotent across any driver and stays closed.                  | holds |       |
