-- ============================================================
-- Mendix direct INSERT with auto-generated object id (PostgreSQL)
-- อ้างอิง: docs/mendix-id-algorithm.md
-- id = (short_id << 48) | (object_sequence << 7) | random(0..127)
--
-- วิธีใช้กับ entity/database ไหนก็ได้: แก้ 3 จุดที่ทำเครื่องหมาย << เท่านั้น
--   1. ชื่อตารางเป้าหมาย          ("module$entity")
--   2. short_id ของ entity       (ดูวิธีหาด้านล่าง)
--   3. รายการคอลัมน์ + ค่าที่ต้องการ insert
--
-- หา short_id ของ entity:
--   SELECT (MAX(id) >> 48) AS short_id FROM "module$entity";  -- decode จากแถวเดิม
--   (หรือดูค่าตรงๆ ใน "mendixsystem$entityidentifier" WHERE short_id = ...)
--
-- คำเตือนสำคัญ:
--   - หยุด Mendix app ก่อนรันทุกครั้ง  runtime ใช้ object_sequence ตัวเดียวกัน
--     รันพร้อมกันเสี่ยง id ชน
--   - ต้องอ่าน + advance object_sequence ใน transaction เดียวกับ INSERT
--     (สคริปต์นี้ล็อกด้วย SELECT ... FOR UPDATE ให้แล้ว)
--   - object_sequence เป็น next-free: advance ทีละ N ตามจำนวนแถวที่ insert
--   - ถ้า entity มี managed columns ให้เพิ่มเข้าไปใน INSERT ด้วย
--     เช่น createddate/changeddate = CURRENT_TIMESTAMP, mxobjectversion = 1
--     (บาง entity เช่น administration$channel ไม่มีคอลัมน์พวกนี้ ก็ไม่ต้องใส่)
-- ============================================================

BEGIN;

-- 1) ล็อกแถว sequence ของ entity เป้าหมาย (กัน insert อื่นแย่งช่วงเดียวกัน)
SELECT id, short_id, object_sequence
FROM "mendixsystem$entityidentifier"
WHERE short_id = 776             -- << short_id ของ entity
FOR UPDATE;

-- 2) INSERT — id ถูก gen จาก short_id/object_sequence อัตโนมัติ
--    ต้องการ N แถว: เปลี่ยน generate_series(0, 0) เป็น generate_series(0, N-1)
--    และเปลี่ยนเลข advance ในข้อ 3 เป็น N
INSERT INTO "administration$channel" (id, channelid, tellerid)   -- << ตาราง + คอลัมน์
SELECT (ei.short_id::bigint << 48)
     | ((ei.object_sequence + gs)::bigint << 7)
     | floor(random() * 128)::bigint,
       'OMS', 'KKTHK'                                            -- << ค่าข้อมูล
FROM "mendixsystem$entityidentifier" ei, generate_series(0, 0) AS gs
WHERE ei.short_id = 776;                                         -- << short_id เดียวกับข้อ 1

-- 3) advance object_sequence (next-free) ตามจำนวนแถวที่ insert
UPDATE "mendixsystem$entityidentifier"
SET object_sequence = object_sequence + 1                        -- << N (จำนวนแถว)
WHERE short_id = 776;                                            -- << short_id เดียวกับข้อ 1

COMMIT;

-- ตรวจผล: decode id ที่เพิ่ง insert
-- SELECT id, (id >> 48) AS short_id,
--        ((id >> 7) & ((1::bigint << 41) - 1)) AS sequence,
--        (id & 127) AS random7
-- FROM "administration$channel" ORDER BY id DESC LIMIT 5;

-- ============================================================
-- เทียบเท่า SQL Server (จาก docs/mendix-id-algorithm.md):
--   1) SELECT ... WITH (UPDLOCK, HOLDLOCK) จาก mendixsystem$entityidentifier
--   2) id = CAST(short_id AS bigint) * 281474976710656
--           + CAST(seq AS bigint) * 128
--           + ABS(CHECKSUM(NEWID())) % 128
--   3) UPDATE mendixsystem$entityidentifier
--      SET object_sequence = object_sequence + N WHERE short_id = ...
-- ============================================================
