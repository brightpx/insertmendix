# Mendix Object ID Algorithm

อัลกอริทึมการ gen Mendix object id ที่ใช้ในโปรเจกต์นี้ อ้างอิงโค้ดจริงที่
`backend/src/ids/mendixId.ts` (encode/decode/gen) และ
`backend/src/insert/directInsert.ts` (อ่าน sequence, insert, advance sequence)

## โครงสร้าง 64 bit

Mendix object id เป็นเลข 64 bit ประกอบ 3 ส่วนต่อกัน:

```
id = (shortId << 48) | (sequence << 7) | random
     └─ 16 bit ─┘     └─ 41 bit ─┘      └ 7 bit ┘
```

| ส่วน | ขนาด | ช่วงค่า | ความหมาย |
|---|---|---|---|
| `shortId` | 16 bit | 0 – 65,535 | รหัสประจำ entity (ค่าคงที่ต่อ entity) |
| `sequence` | 41 bit | 0 – 2,199,023,255,551 | ลำดับของ object ภายใน entity |
| `random` | 7 bit | 0 – 127 | ค่าสุ่มท้าย id ไม่ได้ใช้หา uniqueness |

เขียนเป็นเลขคณิตได้เท่ากัน:

```
id = shortId * 2^48 + sequence * 2^7 + random
   = shortId * 281474976710656 + sequence * 128 + random
```

ต้องใช้ `bigint` เสมอ เพราะค่าเกินขีด 2^53 ที่ JS `number` แม่นยำ (driver ส่งค่ากลับมาเป็น string จึงแปลงด้วย `toBigInt`)

## Encode / Decode

```ts
function encodeId(shortId: bigint, sequence: bigint, random: bigint): bigint {
  return (shortId << 48n) | (sequence << 7n) | random;
}

function decodeId(id: bigint) {
  return {
    shortId: id >> 48n,
    sequence: (id >> 7n) & ((1n << 41n) - 1n),
    random: id & 127n,
  };
}
```

ทุกส่วน validate ช่วงค่าก่อน encode ถ้าเกินลิมิต (เช่น shortId เกิน 16 bit) จะ throw `RangeError`

**ตัวอย่างที่ verify แล้ว** (จาก test `mendixId.test.ts`):

```
encodeId(95n, 3n, 94n) = 26740122787512798
decodeId(26740122787512798) = { shortId: 95, sequence: 3, random: 94 }
```

## ที่มาของแต่ละค่า

อ่านจากตาราง metadata ของ Mendix เองใน DB (`mendixsystem$entityidentifier` ของ entity นั้น):

- `short_id` → `shortId` (16 bit ข้างต้น)
- `object_sequence` → `sequence` เริ่มต้นของรอบ insert

`object_sequence` เป็น **next-free** คือเลขถัดไปที่ยังว่าง ไม่ใช่ `max(id) + 1`
(เคย verify กับ DB จริง `mxloan`: `System.User` มี shortId=153, object_sequence=22101 ขณะที่ id สูงสุดในตารางต่ำกว่าเพราะมีแถวลบไปแล้ว)

## Flow การ gen + insert ในโปรเจกต์นี้

อยู่ใน `directInsert()` (`backend/src/insert/directInsert.ts`) — ทุกขั้นใน **transaction เดียว**, พังตรงไหน rollback หมด:

1. อ่าน entity + identifier (`short_id`, `object_sequence`, identifier row id) ใหม่ทุกครั้ง **ภายใน** transaction (preview เป็นแค่ snapshot เพราะตัวเขียนจริงอาจแย่ง sequence ไปก่อน)
2. `generateIds(shortId, objectSequence, N)` → id ต่อเนื่อง `sequence, sequence+1, …` ส่วน random ใช้ `Math.floor(Math.random() * 128)` เป็น default (uniqueness มาจาก sequence ไม่ใช่ random)
3. INSERT ทุกแถวด้วย id ที่ gen ได้ พร้อม managed columns (`created_date`/`changed_date` = เวลา insert, `owner_id`/`changed_by_id`, `mxobjectversion = 1` เมื่อมี column นั้น)
4. `UPDATE mendixsystem$entityidentifier SET object_sequence = old + N WHERE id = <identifier row id>`
5. commit — id ที่ใช้ไปแล้วจะไม่ถูก gen ซ้ำตราบใดที่ sequence ถูก advance

script ตัวอย่างที่ใช้ flow นี้: `scripts/insert-auto-id.ts` (`--dry-run` เป็น default, `--execute` ต้อง `--confirm-db` ให้ตรง)

## เทียบเท่าเป็น SQL (เขียนเองนอกแอป)

```sql
-- SQL Server
CAST(short_id AS bigint) * 281474976710656
  + CAST(seq AS bigint) * 128
  + ABS(CHECKSUM(NEWID())) % 128;

-- PostgreSQL
(short_id::bigint << 48) | (seq::bigint << 7) | floor(random() * 128)::bigint;
```

ข้อควรระวัง: ต้องอ่านและ advance `object_sequence` ใน transaction เดียวกับ INSERT
(SQL Server: `WITH (UPDLOCK, HOLDLOCK)`, PostgreSQL: `SELECT … FOR UPDATE`)
และ **หยุด Mendix app ก่อน insert ตรง** — runtime แชร์ `object_sequence` ตัวเดียวกันอยู่ ถ้ารันพร้อมกันจะเสี่ยง id ชน

## อย่าสลับกับ AutoNumber

AutoNumber attribute คนละกลไกใน `mendixsystem$sequence`:

- `current_value` เป็น **last-used** (ตัวถัดไปคือ `max(start_value, current_value + 1)`)
- เขียนกลับด้วยค่าล่าสุดที่แจกไป ไม่ใช่ advance เกินแบบ `object_sequence`

ดูรายละเอียดเพิ่มเติมที่หัวข้อ "`object_sequence` is next-free; AutoNumber `current_value` is last-used" ใน `FINDINGS.md`

สคริปต์พร้อมใช้ (หา short_id → entity/table, insert auto id PostgreSQL/SQL Server):
[`mendix-id-scripts.md`](./mendix-id-scripts.md)
