# Mendix ID Scripts (lookup + insert auto id)

รวมสคริปต์ที่ใช้บ่อยคู่กับอัลกอริทึมใน [`mendix-id-algorithm.md`](./mendix-id-algorithm.md)
(`id = (short_id << 48) | (object_sequence << 7) | random`)

> ⚠️ **หยุด Mendix app ก่อน insert/แก้ sequence ทุกครั้ง** — runtime ใช้
> `object_sequence` ตัวเดียวกัน ถ้ารันพร้อมกันเสี่ยง id ชน

---

## 1) ดึงค่า entity / table / `short_id` / `object_sequence`

`short_id` ของทุก entity เก็บอยู่ใน metadata ของ Mendix เอง ไม่ต้องสแกนข้อมูลจริง
(`mendixsystem$entityidentifier.short_id` → join `mendixsystem$entity`)
สคริปต์ insert ทุกตัวด้านล่างใช้ query นี้เป็นแหล่งค่า ไม่ hardcode เลข `short_id`/`object_sequence`

```sql
-- หา entity/table จากชื่อ entity
SELECT e.entity_name,
       e.table_name,
       i.short_id,
       i.object_sequence
FROM mendixsystem$entityidentifier i
JOIN mendixsystem$entity e ON e.id = i.id
WHERE e.entity_name = 'Administration.Channel';
```

ตัวอย่างรูปแบบผลลัพธ์ (ค่าจริงอ่านสดจาก query ทุกครั้ง ไม่ fix ในสคริปต์):

| entity_name | table_name | short_id | object_sequence |
|---|---|---|---|
| `Administration.Channel` | `administration$channel` | `<ค่าจาก query>` | `<ค่าปัจจุบัน>` |

- หรือหาแบบย้อนกลับจาก `short_id`: `WHERE i.short_id = <short_id ที่ต้องการ>` (ใส่ค่าที่ต้องการหาเอง)
- ดูทุก entity (ไม่กรอง): เอา `WHERE` ออก แล้วเพิ่ม `ORDER BY i.short_id`
- ได้ทั้งชื่อ entity (`Administration.Channel`), ชื่อตารางจริง (`administration$channel`),
  `short_id` และ `object_sequence` ปัจจุบัน (next-free: แถวถัดไปใช้ค่านี้เป็น sequence เริ่มต้น)
- ใช้ได้ทั้ง PostgreSQL และ SQL Server และเป็น SELECT ปกติ เห็นผลใน SQL Console / Data Browser

### ทางสำรอง: decode `short_id` จากข้อมูลจริง (`MAX(id) >> 48`)

ใช้เมื่อไม่เชื่อ metadata หรืออยากเช็คย้อนหลังว่าตารางไหนมี id ที่ decode แล้วตรงกับ target
(สคริปต์ PL/pgSQL — รันได้ใน SQL Console เวอร์ชันที่รองรับ notice หรือใน psql/pgAdmin)

```sql
-- หาว่า short_id นี้เป็นของตาราง (entity) ไหน
DO $$
DECLARE
    r record;
    sid bigint;
    target bigint := 0;   -- << ใส่ short_id ที่ต้องการค้นหาแทน 0 (ห้าม fix ค่าไว้ในสคริปต์ insert)
BEGIN
    FOR r IN
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    LOOP
        BEGIN
            EXECUTE format('SELECT MAX(id) >> 48 FROM %I', r.table_name) INTO sid;
            IF sid = target THEN
                RAISE NOTICE 'short_id % -> table "%"', target, r.table_name;
            END IF;
        EXCEPTION WHEN OTHERS THEN
            NULL;  -- ข้ามตารางที่ไม่มีคอลัมน์ id / ไม่มีข้อมูล
        END;
    END LOOP;
END $$;
```

หมายเหตุ: `RAISE NOTICE` จะแสดงใน SQL Console (กล่อง Database messages)
หรือใน psql/pgAdmin — ถ้ารันผ่าน client อื่นที่ไม่รองรับ notices จะเห็นแค่ผลลัพธ์ไม่มี error
และวิธีนี้ช้ากว่า query metadata ด้านบนมาก เพราะต้อง `MAX(id)` ทุกตาราง

---

## 2) Insert auto id (PostgreSQL)

หลักการ: เอาค่าจาก query metadata ข้อ 1 (join ด้วย `e.entity_name`) เก็บลง temp table
**ครั้งเดียว** → ล็อกแถว sequence → gen id จาก `short_id`/`object_sequence` ใน temp →
insert → advance `object_sequence` (next-free) ตามจำนวนแถว **ใน transaction เดียว**
(**ไม่ hardcode `short_id`/`object_sequence`** และไม่ต้องพิมพ์ชื่อ entity ซ้ำหลายจุด —
จุดเดียวในขั้นที่ 1; ถ้าพิมพ์ชื่อ entity เพี้ยนแม้แต่ขั้นเดียวแบบเดิม
จะกลายเป็น INSERT 0 แถวแต่ยัง advance sequence)
(`scripts/insert-auto-id.sql` เป็นไฟล์เดียวกับด้านล่าง)

```sql
-- ============================================================
-- Mendix direct INSERT with auto-generated object id (PostgreSQL)
-- id = (short_id << 48) | (object_sequence << 7) | random(0..127)
--
-- ค่า short_id/object_sequence มาจาก query นี้ทุกครั้ง (ไม่ fix เลข):
--   SELECT e.entity_name, e.table_name, i.short_id, i.object_sequence
--   FROM mendixsystem$entityidentifier i
--   JOIN mendixsystem$entity e ON e.id = i.id
--   WHERE e.entity_name = 'Administration.Channel';
--
-- แก้แค่จุดที่ทำเครื่องหมาย << :
--   1. ชื่อ entity ใน query ขั้นที่ 1 (ครั้งเดียว)
--   2. ชื่อตารางใน INSERT ให้ตรงกับ e.table_name ที่ query คืนมา
--   3. รายการคอลัมน์ + ค่าข้อมูล (+ จำนวนแถว N)
-- ============================================================

BEGIN;

-- 1) เอาค่าจาก query มาตรฐาน เก็บลง temp ครั้งเดียว
CREATE TEMP TABLE tmp_mendix_target ON COMMIT DROP AS
SELECT i.id AS identifier_id,
       e.entity_name,
       e.table_name,
       i.short_id,
       i.object_sequence
FROM "mendixsystem$entityidentifier" i
JOIN "mendixsystem$entity" e ON e.id = i.id
WHERE e.entity_name = 'Administration.Channel';   -- << ชื่อ entity เป้าหมาย

-- 1b) guard: ไม่เจอ entity หยุดทันที (กัน INSERT 0 แถวแล้วยัง advance)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM tmp_mendix_target) THEN
        RAISE EXCEPTION 'entity not found in mendixsystem$entity (check e.entity_name)';
    END IF;
END $$;

-- 2) ล็อกแถว sequence จริง (อ้างแถวเดียวกับที่ดึงมาในขั้น 1)
SELECT i.id, t.entity_name, t.table_name, i.short_id, i.object_sequence
FROM "mendixsystem$entityidentifier" i
JOIN tmp_mendix_target t ON t.identifier_id = i.id
FOR UPDATE OF i;

-- 3) INSERT — id gen จาก short_id/object_sequence ใน temp
--    ต้องการ N แถว: generate_series(0, N-1) และ advance ข้อ 4 เป็น N
INSERT INTO "administration$channel" (id, channelid, tellerid)   -- << ตาราง (= e.table_name) + คอลัมน์
SELECT (t.short_id::bigint << 48)
     | ((t.object_sequence + gs)::bigint << 7)
     | floor(random() * 128)::bigint,
       'OMS', 'KKTHK'                                            -- << ค่าข้อมูล
FROM tmp_mendix_target t
CROSS JOIN generate_series(0, 0) AS gs;

-- 4) advance object_sequence (next-free) ตามจำนวนแถวที่ insert จริง
UPDATE "mendixsystem$entityidentifier" i
SET object_sequence = i.object_sequence + 1                     -- << N (จำนวนแถว)
FROM tmp_mendix_target t
WHERE i.id = t.identifier_id;

COMMIT;

-- ตรวจผล: decode id ที่เพิ่ง insert
-- SELECT id, (id >> 48) AS short_id,
--        ((id >> 7) & ((1::bigint << 41) - 1)) AS sequence,
--        (id & 127) AS random7
-- FROM "administration$channel" ORDER BY id DESC LIMIT 5;
```

### หมายเหตุสำคัญของ insert

- **`object_sequence` เป็น next-free** — หลัง insert N แถวต้องบวกเพิ่ม N
  (ไม่ใช่ `max(id)+1` เพราะแถวที่ลบไปแล้วทิ้งช่วงไว้)
- **managed columns**: ถ้าตารางมีคอลัมน์ของ Mendix ให้ใส่ค่าด้วย เช่น
  `createddate`/`changeddate` = `CURRENT_TIMESTAMP`, `system$owner`/`system$changedby`
  = system user id, `mxobjectversion` = 1
- **AutoNumber attribute** คนละกลไก (`mendixsystem$sequence.current_value` เป็น last-used):
  ค่าถัดไป = `max(start_value, current_value + 1)` และเขียน `current_value` กลับเป็นค่าสุดท้ายที่ใช้
- ค่า `random` 7 bit ไม่ได้ใช้กัน collision — uniqueness มาจาก `sequence` ที่ไม่ซ้ำ
- สคริปต์เต็มแบบแก้ points เดียว: [`scripts/insert-auto-id.sql`](../scripts/insert-auto-id.sql)
- CLI ที่ทำครบทั้ง managed columns/AutoNumber/transaction: [`scripts/insert-auto-id.ts`](../scripts/insert-auto-id.ts)
  (`--dry-run` เป็น default, `--execute` ต้อง `--confirm-db`)

### SQL Server เทียบเท่า

```sql
BEGIN TRANSACTION;

-- 1) เอาค่าจาก query เดียวกับข้อ 1 ลง #target ครั้งเดียว (ไม่ fix short_id)
SELECT e.entity_name, e.table_name, i.id AS identifier_id,
       i.short_id, i.object_sequence
INTO #target
FROM mendixsystem$entityidentifier i WITH (UPDLOCK, HOLDLOCK)
JOIN mendixsystem$entity e ON e.id = i.id
WHERE e.entity_name = 'Administration.Channel';

IF NOT EXISTS (SELECT 1 FROM #target)
    THROW 50001, 'entity not found in mendixsystem$entity (check e.entity_name)', 1;

-- 2) INSERT (N แถว: ใช้ tally/numbers table หรือ VALUES หลายชุด)
INSERT INTO [administration$channel] ([id], [channelid], [tellerid])
SELECT CAST(t.short_id AS bigint) * 281474976710656
     + CAST((t.object_sequence + n) AS bigint) * 128
     + ABS(CHECKSUM(NEWID())) % 128,
       'OMS', 'KKTHK'
FROM #target t
CROSS JOIN (VALUES (0)) AS gs(n);      -- N แถว: (0),(1),...(N-1)

-- 3) advance sequence (next-free) + N
UPDATE i
SET i.object_sequence = i.object_sequence + 1
FROM mendixsystem$entityidentifier i
JOIN #target t ON t.identifier_id = i.id;

COMMIT TRANSACTION;
```

---

## 3) โค้ดในโปรเจกต์ที่เกี่ยวข้อง

| ไฟล์ | หน้าที่ |
|---|---|
| `backend/src/ids/mendixId.ts` | `encodeId` / `decodeId` / `generateIds` (bigint) |
| `backend/src/insert/directInsert.ts` | insert + sequence advance + managed columns/AutoNumber ใน transaction |
| `scripts/insert-auto-id.sql` | สคริปต์ SQL ด้านบน (PostgreSQL) |
| `scripts/insert-auto-id.ts` | CLI insert auto id (dry-run / execute) |
| `docs/mendix-id-algorithm.md` | รายละเอียดอัลกอริทึมและข้อควรระวังทั้งหมด |
