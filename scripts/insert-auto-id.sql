-- ============================================================
-- Mendix direct INSERT with auto-generated object id (PostgreSQL)
-- อ้างอิง: docs/mendix-id-algorithm.md / docs/mendix-id-scripts.md
-- id = (short_id << 48) | (object_sequence << 7) | random(0..127)
--
-- สคริปต์นี้ "ไม่ fix short_id/object_sequence" — เอาค่าทั้งสองจาก query มาตรฐาน:
--   SELECT e.entity_name, e.table_name, i.short_id, i.object_sequence
--   FROM mendixsystem$entityidentifier i
--   JOIN mendixsystem$entity e ON e.id = i.id
--   WHERE e.entity_name = 'Administration.Channel';
-- เก็บผลลง temp table ครั้งเดียว แล้วทุกขั้นใช้ค่าจาก temp นั้น
-- (ไม่ต้องพิมพ์ entity_name ซ้ำหลายจุด ไม่เสี่ยงพิมพ์เพี้ยนทีละจุด)
--
-- แก้แค่จุดที่มี << :
--   1. ชื่อ entity ใน query ขั้นที่ 1 (WHERE e.entity_name = ...)
--   2. ชื่อตารางใน INSERT — ต้องตรงกับ e.table_name ที่ query คืนมา
--      (INSERT ธรรมดาเปลี่ยนชื่อตารางแบบ dynamic ไม่ได้)
--   3. รายการคอลัมน์ + ค่าข้อมูลใน INSERT (และจำนวนแถว N)
--
-- คำเตือนสำคัญ:
--   - หยุด Mendix app ก่อนรันทุกครั้ง runtime ใช้ object_sequence ตัวเดียวกัน
--     รันพร้อมกันเสี่ยง id ชน
--   - ต้องอ่าน + lock sequence และ advance ใน transaction เดียวกับ INSERT
--   - object_sequence เป็น next-free: advance +N ตามจำนวนแถวที่ insert จริง
--   - ถ้า entity มี managed columns ให้เพิ่มเข้าไปใน INSERT ด้วย
--     เช่น createddate/changeddate = CURRENT_TIMESTAMP, mxobjectversion = 1
--     (administration$channel ไม่มีคอลัมน์พวกนี้)
-- ============================================================

BEGIN;

-- 1) เอาค่า (entity_name/table_name/short_id/object_sequence) จาก query มาตรฐาน
--    เก็บลง temp table ครั้งเดียว ใช้ร่วมทุกขั้นด้านล่าง
CREATE TEMP TABLE tmp_mendix_target ON COMMIT DROP AS
SELECT i.id AS identifier_id,
       e.entity_name,
       e.table_name,
       i.short_id,
       i.object_sequence
FROM "mendixsystem$entityidentifier" i
JOIN "mendixsystem$entity" e ON e.id = i.id
WHERE e.entity_name = 'Administration.Channel';   -- << ชื่อ entity เป้าหมาย

-- 1b) guard: ไม่เจอ entity ต้องหยุดทันที (กัน INSERT 0 แถวแล้วยัง advance sequence)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM tmp_mendix_target) THEN
        RAISE EXCEPTION 'entity not found in mendixsystem$entity (check e.entity_name)';
    END IF;
END $$;

-- ดูค่าที่จะใช้จริงก่อน insert:
-- SELECT * FROM tmp_mendix_target;

-- 2) ล็อกแถว sequence จริง (อ้างแถวเดียวกับที่ดึงมาในขั้น 1)
SELECT i.id, t.entity_name, t.table_name, i.short_id, i.object_sequence
FROM "mendixsystem$entityidentifier" i
JOIN tmp_mendix_target t ON t.identifier_id = i.id
FOR UPDATE OF i;

-- 3) INSERT — id gen จาก short_id/object_sequence ใน temp
--    ต้องการ N แถว: เปลี่ยน generate_series(0, 0) เป็น generate_series(0, N-1)
--    และเปลี่ยนเลข advance ในข้อ 4 เป็น N
INSERT INTO "administration$channel" (id, channelid, tellerid)   -- << ตาราง (= e.table_name จากขั้น 1) + คอลัมน์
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

-- ============================================================
-- เทียบเท่า SQL Server (จาก docs/mendix-id-algorithm.md):
--   ใช้ query เดียวกันเป๊ะ เก็บลง #target ครั้งเดียว:
--   SELECT e.entity_name, e.table_name, i.id AS identifier_id,
--          i.short_id, i.object_sequence
--   INTO #target
--   FROM mendixsystem$entityidentifier i WITH (UPDLOCK, HOLDLOCK)
--   JOIN mendixsystem$entity e ON e.id = i.id
--   WHERE e.entity_name = 'Administration.Channel';
--   IF NOT EXISTS (SELECT 1 FROM #target) THROW 50001, 'entity not found', 1;
--   INSERT INTO [administration$channel] ([id], [channelid], [tellerid])
--   SELECT CAST(t.short_id AS bigint) * 281474976710656
--        + CAST((t.object_sequence + n) AS bigint) * 128
--        + ABS(CHECKSUM(NEWID())) % 128, 'OMS', 'KKTHK'
--   FROM #target t CROSS JOIN (VALUES (0)) AS gs(n);
--   UPDATE i SET i.object_sequence = i.object_sequence + 1
--   FROM mendixsystem$entityidentifier i JOIN #target t ON t.identifier_id = i.id;
-- ============================================================
