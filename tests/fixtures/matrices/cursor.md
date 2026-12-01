# Cursor

How does a `Cursor` transition across iteration, mutation, scope admission, and close?

## Reading

Each rule reads `from`, `event`, `scope`, and `more`, concluding the next `to` state, `error` code, `done` flag, and whether a current row is `present`.

## Axes

| column  | part      | from                                                                 |
| ------- | --------- | -------------------------------------------------------------------- |
| from    | condition | `Cursor` state (`positioned`, `cleared`, `exhausted`, `closed`)      |
| event   | condition | `Cursor` method (`next`, `update`, `remove`, `close`)                |
| scope   | condition | Enclosing `TransactionScope` state (`active`, `settled`)             |
| more    | condition | Whether a readable key remains ahead (`yes`, `no`)                   |
| to      | outcome   | Next `Cursor` state (`positioned`, `cleared`, `exhausted`, `closed`) |
| error   | outcome   | Error outcome (`ok`, `conflict`)                                     |
| done    | outcome   | Resulting `cursor.done` flag (`yes`, `no`)                           |
| present | outcome   | Whether `cursor.value !== undefined` (`yes`, `no`)                   |

## Cursor transitions

| id        | from                                         | event                    | scope             | more      | to         | error    | done | present | why                                                                                                | state | today |
| --------- | -------------------------------------------- | ------------------------ | ----------------- | --------- | ---------- | -------- | ---- | ------- | -------------------------------------------------------------------------------------------------- | ----- | ----- |
| cursor-1  | positioned \| cleared                        | next                     | active            | yes       | positioned | ok       | no   | yes     | Calling next from positioned or cleared inside an active scope when more rows exist advances.      | holds |       |
| cursor-2  | positioned \| cleared                        | next                     | active            | no        | exhausted  | ok       | yes  | no      | Calling next from positioned or cleared inside an active scope when no more rows exist exhausts.   | holds |       |
| cursor-3  | exhausted                                    | next                     | active            | yes \| no | exhausted  | ok       | yes  | no      | Calling next on an exhausted cursor inside an active scope stays exhausted.                        | holds |       |
| cursor-4  | closed                                       | next                     | active            | yes \| no | closed     | ok       | yes  | no      | Calling next on a closed cursor inside an active scope leaves it closed.                           | holds |       |
| cursor-5  | positioned                                   | update                   | active            | yes \| no | positioned | ok       | no   | yes     | Calling update on a positioned cursor inside an active scope refreshes value and stays positioned. | holds |       |
| cursor-6  | cleared                                      | update \| remove         | active            | yes \| no | cleared    | ok       | no   | no      | Calling update or remove on a cleared cursor inside an active scope is a no-op.                    | holds |       |
| cursor-7  | exhausted                                    | update \| remove         | active            | yes \| no | exhausted  | ok       | yes  | no      | Calling update or remove on an exhausted cursor inside an active scope leaves it exhausted.        | holds |       |
| cursor-8  | closed                                       | update \| remove         | active            | yes \| no | closed     | ok       | yes  | no      | Calling update or remove on a closed cursor inside an active scope leaves it closed.               | holds |       |
| cursor-9  | positioned                                   | remove                   | active            | yes \| no | cleared    | ok       | no   | no      | Calling remove on a positioned cursor inside an active scope deletes the row and clears value.     | holds |       |
| cursor-10 | positioned                                   | next \| update \| remove | settled           | yes \| no | positioned | conflict | no   | yes     | Calling next, update, or remove on a positioned cursor after the scope settled rejects conflict.   | holds |       |
| cursor-11 | cleared                                      | next \| update \| remove | settled           | yes \| no | cleared    | conflict | no   | no      | Calling next, update, or remove on a cleared cursor after the scope settled rejects conflict.      | holds |       |
| cursor-12 | exhausted                                    | next \| update \| remove | settled           | yes \| no | exhausted  | conflict | yes  | no      | Calling next, update, or remove on an exhausted cursor after the scope settled rejects conflict.   | holds |       |
| cursor-13 | closed                                       | next \| update \| remove | settled           | yes \| no | closed     | conflict | yes  | no      | Calling next, update, or remove on a closed cursor after the scope settled rejects conflict.       | holds |       |
| cursor-14 | positioned \| cleared \| exhausted \| closed | close                    | active \| settled | yes \| no | closed     | ok       | yes  | no      | Calling close from any state and scope closes the cursor synchronously without error.              | holds |       |
