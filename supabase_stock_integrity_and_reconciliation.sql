-- ============================================================================
-- SPAREZY MIS - SALES INTEGRITY, ATOMIC TRANSACTIONS & STOCK RECONCILIATION
-- ============================================================================
-- Safe, idempotent PostgreSQL migration for Supabase (public, hyundai, mahindra).
-- Preserves Row Level Security (RLS), fixes role checks for Owner/Admin/Manager,
-- adds persistent inventory_movements & stock reconciliation ledgers with
-- DB-level unique constraints, and adds atomic transaction RPC functions.
-- ============================================================================

-- 1. Ensure required schemas exist
CREATE SCHEMA IF NOT EXISTS public;
CREATE SCHEMA IF NOT EXISTS hyundai;
CREATE SCHEMA IF NOT EXISTS mahindra;

-- 2. Add missing sales.created_by_role & align returns columns safely
ALTER TABLE hyundai.sales ADD COLUMN IF NOT EXISTS created_by_role TEXT;
ALTER TABLE mahindra.sales ADD COLUMN IF NOT EXISTS created_by_role TEXT;

ALTER TABLE hyundai.returns ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE hyundai.returns ADD COLUMN IF NOT EXISTS payment_treatment TEXT NOT NULL DEFAULT 'Refund Paid (Cash/UPI)';
ALTER TABLE hyundai.returns ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE hyundai.returns ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL;

ALTER TABLE mahindra.returns ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE mahindra.returns ADD COLUMN IF NOT EXISTS payment_treatment TEXT NOT NULL DEFAULT 'Refund Paid (Cash/UPI)';
ALTER TABLE mahindra.returns ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE mahindra.returns ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL;

-- 3. Persistent Inventory Movements Ledger per Brand Schema
CREATE TABLE IF NOT EXISTS hyundai.inventory_movements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    part_id UUID REFERENCES hyundai.inventory(id) ON DELETE SET NULL,
    part_no TEXT NOT NULL,
    part_name TEXT,
    movement_type TEXT NOT NULL CHECK (movement_type IN (
        'sale', 'sale_return', 'sale_undo', 'purchase', 'purchase_delete',
        'manual_adjustment', 'bulk_update', 'historical_recovery'
    )),
    quantity_change INTEGER NOT NULL,
    quantity_before INTEGER,
    quantity_after INTEGER,
    reference_type TEXT NOT NULL CHECK (reference_type IN (
        'sale', 'return', 'purchase', 'bulk_update', 'manual', 'reconciliation'
    )),
    reference_id TEXT NOT NULL,
    reference_item_id TEXT,
    operation_id TEXT,
    created_by TEXT NOT NULL,
    created_by_role TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE TABLE IF NOT EXISTS mahindra.inventory_movements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    part_id UUID REFERENCES mahindra.inventory(id) ON DELETE SET NULL,
    part_no TEXT NOT NULL,
    part_name TEXT,
    movement_type TEXT NOT NULL CHECK (movement_type IN (
        'sale', 'sale_return', 'sale_undo', 'purchase', 'purchase_delete',
        'manual_adjustment', 'bulk_update', 'historical_recovery'
    )),
    quantity_change INTEGER NOT NULL,
    quantity_before INTEGER,
    quantity_after INTEGER,
    reference_type TEXT NOT NULL CHECK (reference_type IN (
        'sale', 'return', 'purchase', 'bulk_update', 'manual', 'reconciliation'
    )),
    reference_id TEXT NOT NULL,
    reference_item_id TEXT,
    operation_id TEXT,
    created_by TEXT NOT NULL,
    created_by_role TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hyundai_inv_mov_part_no ON hyundai.inventory_movements (part_no);
CREATE INDEX IF NOT EXISTS idx_hyundai_inv_mov_ref ON hyundai.inventory_movements (reference_type, reference_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hyundai_inv_mov_dedup
    ON hyundai.inventory_movements (movement_type, reference_type, reference_id, reference_item_id)
    WHERE reference_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mahindra_inv_mov_part_no ON mahindra.inventory_movements (part_no);
CREATE INDEX IF NOT EXISTS idx_mahindra_inv_mov_ref ON mahindra.inventory_movements (reference_type, reference_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_mahindra_inv_mov_dedup
    ON mahindra.inventory_movements (movement_type, reference_type, reference_id, reference_item_id)
    WHERE reference_item_id IS NOT NULL;

-- 4. Permanent Owner-Only Stock Reconciliation Ledger Tables (public)
CREATE TABLE IF NOT EXISTS public.stock_reconciliation_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    brand TEXT NOT NULL CHECK (brand IN ('Hyundai', 'Mahindra')),
    mode TEXT NOT NULL CHECK (mode IN ('dry_run', 'apply')),
    operator_id TEXT NOT NULL,
    operator_name TEXT NOT NULL,
    operator_role TEXT NOT NULL,
    backup_confirmed BOOLEAN NOT NULL DEFAULT false,
    total_invoices_scanned INTEGER NOT NULL DEFAULT 0,
    missing_sale_items_count INTEGER NOT NULL DEFAULT 0,
    already_deducted_count INTEGER NOT NULL DEFAULT 0,
    missing_deductions_count INTEGER NOT NULL DEFAULT 0,
    partial_deductions_count INTEGER NOT NULL DEFAULT 0,
    unverified_count INTEGER NOT NULL DEFAULT 0,
    recovered_invoices_count INTEGER NOT NULL DEFAULT 0,
    total_units_recovered INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'partial', 'failed', 'dry_run')),
    summary_notes TEXT,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL,
    completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.stock_reconciliation_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id UUID REFERENCES public.stock_reconciliation_runs(id) ON DELETE CASCADE,
    brand TEXT NOT NULL CHECK (brand IN ('Hyundai', 'Mahindra')),
    sale_id TEXT NOT NULL,
    sale_item_id TEXT NOT NULL,
    invoice_no TEXT NOT NULL,
    part_id TEXT,
    part_no TEXT NOT NULL,
    part_name TEXT NOT NULL,
    adjustment_qty INTEGER NOT NULL DEFAULT 0 CHECK (adjustment_qty >= 0),
    action_type TEXT NOT NULL CHECK (action_type IN ('RECOVER_ITEMS', 'DEDUCT_STOCK', 'RECOVER_AND_DEDUCT')),
    status TEXT NOT NULL CHECK (status IN (
        'applied', 'skipped_already_recovered', 'skipped_insufficient_stock', 'flagged_manual'
    )),
    operator_id TEXT NOT NULL,
    operator_name TEXT NOT NULL,
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- DB-level permanent idempotency guard: a stock deduction for (brand, sale_id, sale_item_id)
-- can ONLY ever be applied ONCE.
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_recon_applied_stock_dedup
    ON public.stock_reconciliation_entries (brand, sale_id, sale_item_id)
    WHERE status = 'applied' AND adjustment_qty > 0;

-- DB-level item restoration idempotency guard: missing sale_item row can only be restored once
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_recon_applied_item_dedup
    ON public.stock_reconciliation_entries (brand, sale_id, sale_item_id, action_type)
    WHERE status = 'applied';

CREATE INDEX IF NOT EXISTS idx_stock_recon_entries_run_id ON public.stock_reconciliation_entries (run_id);
CREATE INDEX IF NOT EXISTS idx_stock_recon_entries_sale ON public.stock_reconciliation_entries (brand, sale_id);

-- Helpful query indexes on sales & sale_items for fast full-history queries
CREATE INDEX IF NOT EXISTS idx_hyundai_sales_created_at ON hyundai.sales (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hyundai_sale_items_sale_id ON hyundai.sale_items (sale_id);
CREATE INDEX IF NOT EXISTS idx_mahindra_sales_created_at ON mahindra.sales (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mahindra_sale_items_sale_id ON mahindra.sale_items (sale_id);

-- 5. RLS Helper Functions & Role-Scoped Policies (WITHOUT disabling RLS)
CREATE OR REPLACE FUNCTION public.is_owner()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.users
        WHERE lower(email) = lower(auth.jwt()->>'email')
          AND role = 'Owner'
          AND status = 'Active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_owner_or_admin()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.users
        WHERE lower(email) = lower(auth.jwt()->>'email')
          AND role IN ('Owner', 'Admin')
          AND status = 'Active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_manager()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.users
        WHERE lower(email) = lower(auth.jwt()->>'email')
          AND role = 'Manager'
          AND status = 'Active'
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_active_operator()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.users
        WHERE lower(email) = lower(auth.jwt()->>'email')
          AND status = 'Active'
    );
END;
$$;

-- Enable RLS on all operational, movement, and reconciliation tables
ALTER TABLE public.stock_reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_reconciliation_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE hyundai.inventory_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE mahindra.inventory_movements ENABLE ROW LEVEL SECURITY;

-- Owner-only policies for Reconciliation Ledger
DROP POLICY IF EXISTS owner_only_recon_runs ON public.stock_reconciliation_runs;
CREATE POLICY owner_only_recon_runs ON public.stock_reconciliation_runs
    FOR ALL TO authenticated
    USING (public.is_owner())
    WITH CHECK (public.is_owner());

DROP POLICY IF EXISTS owner_only_recon_entries ON public.stock_reconciliation_entries;
CREATE POLICY owner_only_recon_entries ON public.stock_reconciliation_entries
    FOR ALL TO authenticated
    USING (public.is_owner())
    WITH CHECK (public.is_owner());

-- Active Operator policies for Inventory Movements (Owner, Admin, Manager)
DROP POLICY IF EXISTS operator_select_hyundai_movements ON hyundai.inventory_movements;
CREATE POLICY operator_select_hyundai_movements ON hyundai.inventory_movements
    FOR SELECT TO authenticated
    USING (public.is_active_operator());

DROP POLICY IF EXISTS operator_insert_hyundai_movements ON hyundai.inventory_movements;
CREATE POLICY operator_insert_hyundai_movements ON hyundai.inventory_movements
    FOR INSERT TO authenticated
    WITH CHECK (public.is_active_operator());

DROP POLICY IF EXISTS operator_select_mahindra_movements ON mahindra.inventory_movements;
CREATE POLICY operator_select_mahindra_movements ON mahindra.inventory_movements
    FOR SELECT TO authenticated
    USING (public.is_active_operator());

DROP POLICY IF EXISTS operator_insert_mahindra_movements ON mahindra.inventory_movements;
CREATE POLICY operator_insert_mahindra_movements ON mahindra.inventory_movements
    FOR INSERT TO authenticated
    WITH CHECK (public.is_active_operator());

-- Ensure Owner, Admin, and Manager all have explicit RLS permissions on Hyundai & Mahindra operational tables
-- (fixes silent blocks where Admin or Manager was rejected by older strict policies)
DO $$
DECLARE
    sch text;
    tbl text;
BEGIN
    FOR sch IN SELECT unnest(ARRAY['hyundai', 'mahindra']) LOOP
        FOR tbl IN SELECT unnest(ARRAY['inventory', 'sales', 'sale_items', 'returns', 'purchases', 'purchase_items', 'bulk_update_history', 'mrp_history']) LOOP
            EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY;', sch, tbl);
            EXECUTE format('DROP POLICY IF EXISTS "%s_%s_operator_policy" ON %I.%I;', sch, tbl, sch, tbl);
            EXECUTE format('CREATE POLICY "%s_%s_operator_policy" ON %I.%I FOR ALL TO authenticated USING (public.is_active_operator()) WITH CHECK (public.is_active_operator());', sch, tbl, sch, tbl);
        END LOOP;
    END LOOP;
END $$;

-- Ensure transaction_logs allows active operators to insert AND Owner/Admin to select
ALTER TABLE public.transaction_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_admin_select_logs ON public.transaction_logs;
CREATE POLICY owner_admin_select_logs ON public.transaction_logs
    FOR SELECT TO authenticated
    USING (public.is_owner_or_admin() OR public.is_active_operator());

DROP POLICY IF EXISTS operator_insert_logs ON public.transaction_logs;
CREATE POLICY operator_insert_logs ON public.transaction_logs
    FOR INSERT TO authenticated
    WITH CHECK (public.is_active_operator());

-- 6. ATOMIC FUTURE SALE RPC (All-or-Nothing Postgres Transaction)
CREATE OR REPLACE FUNCTION public.create_sale_atomic(
    p_brand TEXT,
    p_sale JSONB,
    p_items JSONB,
    p_user_id TEXT,
    p_user_name TEXT,
    p_user_role TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, hyundai, mahindra
AS $$
DECLARE
    v_brand TEXT := lower(trim(COALESCE(p_brand, '')));
    v_brand_title TEXT;
    v_sale_id UUID;
    v_invoice_no TEXT;
    v_sale_date TIMESTAMPTZ;
    v_created_at TIMESTAMPTZ;
    v_customer_id UUID;
    v_customer_name TEXT;
    v_customer_category TEXT;
    v_subtotal NUMERIC(12,2) := COALESCE((p_sale->>'subtotal')::NUMERIC(12,2), 0);
    v_discount_pct NUMERIC(5,2) := COALESCE((p_sale->>'discount_percentage')::NUMERIC(5,2), 0);
    v_discount_amt NUMERIC(12,2) := COALESCE((p_sale->>'discount_amount')::NUMERIC(12,2), 0);
    v_total_amt NUMERIC(12,2) := COALESCE((p_sale->>'total_amount')::NUMERIC(12,2), 0);
    v_payment_type TEXT := COALESCE(NULLIF(p_sale->>'payment_type', ''), 'Cash');
    v_payment_status TEXT := COALESCE(NULLIF(p_sale->>'payment_status', ''), 'Paid');
    v_paid_amt NUMERIC(12,2) := COALESCE((p_sale->>'paid_amount')::NUMERIC(12,2), 0);
    v_pending_amt NUMERIC(12,2) := COALESCE((p_sale->>'pending_amount')::NUMERIC(12,2), 0);
    v_item JSONB;
    v_item_id UUID;
    v_part_no TEXT;
    v_qty INTEGER;
    v_mrp NUMERIC(12,2);
    v_is_net BOOLEAN;
    v_net_price NUMERIC(12,2);
    v_item_disc NUMERIC(5,2);
    v_final_amt NUMERIC(12,2);
    v_inv_id UUID;
    v_inv_part_no TEXT;
    v_inv_part_name TEXT;
    v_inv_qty INTEGER;
    v_inv_after INTEGER;
    v_items_out JSONB := '[]'::JSONB;
    v_sale_out JSONB;
    v_caller_email TEXT := lower(COALESCE(auth.jwt()->>'email', ''));
    v_item_count INTEGER := COALESCE(jsonb_array_length(p_items), 0);
BEGIN
    IF v_brand NOT IN ('hyundai', 'mahindra') THEN
        RAISE EXCEPTION 'Invalid brand schema specified: %', p_brand;
    END IF;
    v_brand_title := CASE WHEN v_brand = 'hyundai' THEN 'Hyundai' ELSE 'Mahindra' END;

    IF v_caller_email <> '' AND NOT public.is_active_operator() THEN
        RAISE EXCEPTION 'Unauthorized: Active operator permissions required to create sales.';
    END IF;

    IF v_item_count <= 0 THEN
        RAISE EXCEPTION 'Cannot create sale invoice with zero line items.';
    END IF;

    v_sale_id := COALESCE(NULLIF(p_sale->>'id', '')::UUID, gen_random_uuid());
    v_invoice_no := NULLIF(trim(COALESCE(p_sale->>'invoice_no', '')), '');
    v_sale_date := COALESCE(NULLIF(p_sale->>'sale_date', '')::TIMESTAMPTZ, timezone('utc'::text, now()));
    v_created_at := COALESCE(NULLIF(p_sale->>'created_at', '')::TIMESTAMPTZ, timezone('utc'::text, now()));
    v_customer_id := (p_sale->>'customer_id')::UUID;
    v_customer_name := p_sale->>'customer_name';
    v_customer_category := p_sale->>'customer_category';

    IF v_invoice_no IS NULL THEN
        v_invoice_no := 'INV-' || upper(substr(v_brand, 1, 3)) || '-' || to_char(now(), 'YYYYMMDDHH24MISS') || '-' || upper(substr(v_sale_id::TEXT, 1, 4));
    END IF;

    -- Insert parent sale header FIRST so FK constraints on sale_items succeed atomically
    IF v_brand = 'hyundai' THEN
        INSERT INTO hyundai.sales (
            id, invoice_no, customer_id, customer_name, customer_category, sale_date,
            subtotal, discount_percentage, discount_amount, total_amount,
            payment_type, payment_status, paid_amount, pending_amount,
            has_return, returned_items_count, created_by, created_by_role, created_at
        ) VALUES (
            v_sale_id, v_invoice_no, v_customer_id, v_customer_name, v_customer_category, v_sale_date,
            v_subtotal, v_discount_pct, v_discount_amt, v_total_amt,
            v_payment_type, v_payment_status, v_paid_amt, v_pending_amt,
            false, 0, COALESCE(p_user_name, 'Staff'), COALESCE(p_user_role, 'Manager'), v_created_at
        );
    ELSE
        INSERT INTO mahindra.sales (
            id, invoice_no, customer_id, customer_name, customer_category, sale_date,
            subtotal, discount_percentage, discount_amount, total_amount,
            payment_type, payment_status, paid_amount, pending_amount,
            has_return, returned_items_count, created_by, created_by_role, created_at
        ) VALUES (
            v_sale_id, v_invoice_no, v_customer_id, v_customer_name, v_customer_category, v_sale_date,
            v_subtotal, v_discount_pct, v_discount_amt, v_total_amt,
            v_payment_type, v_payment_status, v_paid_amt, v_pending_amt,
            false, 0, COALESCE(p_user_name, 'Staff'), COALESCE(p_user_role, 'Manager'), v_created_at
        );
    END IF;

    -- Lock inventory rows in deterministic order & insert sale_items + deduct stock + record inventory_movements
    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
        v_item_id := COALESCE(NULLIF(v_item->>'id', '')::UUID, gen_random_uuid());
        v_part_no := trim(v_item->>'part_no');
        v_qty := COALESCE((v_item->>'quantity')::INTEGER, 0);
        v_is_net := COALESCE((v_item->>'is_net_price')::BOOLEAN, false);
        v_net_price := CASE WHEN v_item ? 'net_price' AND NULLIF(v_item->>'net_price', '') IS NOT NULL THEN (v_item->>'net_price')::NUMERIC(12,2) ELSE NULL END;
        v_item_disc := CASE WHEN v_is_net THEN 0 ELSE COALESCE((v_item->>'discount_percentage')::NUMERIC(5,2), 0) END;

        IF v_qty <= 0 THEN
            RAISE EXCEPTION 'Invalid quantity (%) for part %', v_qty, v_part_no;
        END IF;

        IF v_brand = 'hyundai' THEN
            SELECT id, part_no, part_name, quantity, mrp
            INTO v_inv_id, v_inv_part_no, v_inv_part_name, v_inv_qty, v_mrp
            FROM hyundai.inventory
            WHERE lower(trim(part_no)) = lower(v_part_no)
            FOR UPDATE;
        ELSE
            SELECT id, part_no, part_name, quantity, mrp
            INTO v_inv_id, v_inv_part_no, v_inv_part_name, v_inv_qty, v_mrp
            FROM mahindra.inventory
            WHERE lower(trim(part_no)) = lower(v_part_no)
            FOR UPDATE;
        END IF;

        IF v_inv_id IS NULL THEN
            RAISE EXCEPTION 'Part number % not found in % inventory.', v_part_no, v_brand_title;
        END IF;

        IF v_inv_qty < v_qty THEN
            RAISE EXCEPTION 'Insufficient stock for Part No %. Available: %, Requested: %', v_inv_part_no, v_inv_qty, v_qty;
        END IF;

        IF v_item ? 'mrp' AND NULLIF(v_item->>'mrp', '') IS NOT NULL THEN
            v_mrp := (v_item->>'mrp')::NUMERIC(12,2);
        END IF;

        IF v_item ? 'final_amount' AND NULLIF(v_item->>'final_amount', '') IS NOT NULL THEN
            v_final_amt := (v_item->>'final_amount')::NUMERIC(12,2);
        ELSE
            v_final_amt := (CASE WHEN v_is_net AND v_net_price IS NOT NULL THEN v_net_price ELSE v_mrp END) * v_qty * (1 - (v_item_disc / 100.0));
        END IF;

        v_inv_after := v_inv_qty - v_qty;

        IF v_brand = 'hyundai' THEN
            UPDATE hyundai.inventory
            SET quantity = v_inv_after, is_active = true, archived_at = NULL, updated_at = timezone('utc'::text, now())
            WHERE id = v_inv_id;

            INSERT INTO hyundai.sale_items (
                id, sale_id, part_no, part_name, quantity, mrp,
                is_net_price, net_price, discount_percentage, final_amount, returned_quantity, created_at
            ) VALUES (
                v_item_id, v_sale_id, v_inv_part_no, v_inv_part_name, v_qty, v_mrp,
                v_is_net, v_net_price, v_item_disc, v_final_amt, 0, v_created_at
            );

            INSERT INTO hyundai.inventory_movements (
                part_id, part_no, part_name, movement_type, quantity_change,
                quantity_before, quantity_after, reference_type, reference_id,
                reference_item_id, operation_id, created_by, created_by_role, notes, created_at
            ) VALUES (
                v_inv_id, v_inv_part_no, v_inv_part_name, 'sale', -v_qty,
                v_inv_qty, v_inv_after, 'sale', v_sale_id::TEXT,
                v_item_id::TEXT, v_sale_id::TEXT, COALESCE(p_user_name, 'Staff'), COALESCE(p_user_role, 'Manager'),
                'Atomic sale deduction for ' || v_invoice_no, v_created_at
            );
        ELSE
            UPDATE mahindra.inventory
            SET quantity = v_inv_after, is_active = true, archived_at = NULL, updated_at = timezone('utc'::text, now())
            WHERE id = v_inv_id;

            INSERT INTO mahindra.sale_items (
                id, sale_id, part_no, part_name, quantity, mrp,
                is_net_price, net_price, discount_percentage, final_amount, returned_quantity, created_at
            ) VALUES (
                v_item_id, v_sale_id, v_inv_part_no, v_inv_part_name, v_qty, v_mrp,
                v_is_net, v_net_price, v_item_disc, v_final_amt, 0, v_created_at
            );

            INSERT INTO mahindra.inventory_movements (
                part_id, part_no, part_name, movement_type, quantity_change,
                quantity_before, quantity_after, reference_type, reference_id,
                reference_item_id, operation_id, created_by, created_by_role, notes, created_at
            ) VALUES (
                v_inv_id, v_inv_part_no, v_inv_part_name, 'sale', -v_qty,
                v_inv_qty, v_inv_after, 'sale', v_sale_id::TEXT,
                v_item_id::TEXT, v_sale_id::TEXT, COALESCE(p_user_name, 'Staff'), COALESCE(p_user_role, 'Manager'),
                'Atomic sale deduction for ' || v_invoice_no, v_created_at
            );
        END IF;

        v_items_out := v_items_out || jsonb_build_object(
            'id', v_item_id,
            'sale_id', v_sale_id,
            'part_no', v_inv_part_no,
            'part_name', v_inv_part_name,
            'quantity', v_qty,
            'mrp', v_mrp,
            'is_net_price', v_is_net,
            'net_price', v_net_price,
            'discount_percentage', v_item_disc,
            'final_amount', v_final_amt,
            'returned_quantity', 0,
            'created_at', v_created_at
        );
    END LOOP;

    -- Insert Customer Khatabook Ledger Entries
    INSERT INTO public.customer_ledger (
        customer_id, customer_name, brand, date, entry_type, reference_no,
        debit, credit, balance, notes, created_by, created_at
    ) VALUES (
        v_customer_id, v_customer_name, v_brand_title, v_sale_date, 'Sale Bill', v_invoice_no,
        v_total_amt, 0, 0, 'Sale Bill ' || v_invoice_no || ' (' || v_item_count || ' items)',
        COALESCE(p_user_name, 'Staff'), v_created_at
    );

    IF v_paid_amt > 0 THEN
        INSERT INTO public.customer_ledger (
            customer_id, customer_name, brand, date, entry_type, reference_no,
            debit, credit, balance, payment_mode, notes, created_by, created_at
        ) VALUES (
            v_customer_id, v_customer_name, v_brand_title, v_sale_date, 'Payment Received', v_invoice_no,
            0, v_paid_amt, 0,
            CASE WHEN v_payment_type = 'UPI' THEN 'UPI' WHEN v_payment_type = 'Cash' THEN 'Cash' ELSE 'Mixed' END,
            'Payment received (' || v_payment_type || ') for ' || v_invoice_no,
            COALESCE(p_user_name, 'Staff'), v_created_at + interval '100 milliseconds'
        );
    END IF;

    v_sale_out := jsonb_build_object(
        'id', v_sale_id,
        'invoice_no', v_invoice_no,
        'customer_id', v_customer_id,
        'customer_name', v_customer_name,
        'customer_category', v_customer_category,
        'sale_date', v_sale_date,
        'subtotal', v_subtotal,
        'discount_percentage', v_discount_pct,
        'discount_amount', v_discount_amt,
        'total_amount', v_total_amt,
        'payment_type', v_payment_type,
        'payment_status', v_payment_status,
        'paid_amount', v_paid_amt,
        'pending_amount', v_pending_amt,
        'has_return', false,
        'returned_items_count', 0,
        'created_by', COALESCE(p_user_name, 'Staff'),
        'created_by_role', COALESCE(p_user_role, 'Manager'),
        'created_at', v_created_at,
        'items', v_items_out
    );

    -- Write successful Audit Log atomically inside the same transaction
    INSERT INTO public.transaction_logs (
        user_id, user_name, action_type, module_name, description, old_data, new_data, created_at
    ) VALUES (
        COALESCE(p_user_id, 'system'),
        COALESCE(p_user_name, 'Staff'),
        'Create Sale',
        'Sales',
        'Created invoice ' || v_invoice_no || ' for ' || v_customer_name || ' (Rs ' || round(v_total_amt, 2)::TEXT || ', Mode: ' || v_payment_type || ')',
        NULL,
        v_sale_out,
        v_created_at
    );

    RETURN v_sale_out;
END;
$$;

-- 7. ATOMIC RETURN RPC
CREATE OR REPLACE FUNCTION public.process_return_atomic(
    p_brand TEXT,
    p_sale_id UUID,
    p_sale_item_id UUID,
    p_returned_qty INTEGER,
    p_refund_amount NUMERIC,
    p_payment_treatment TEXT,
    p_notes TEXT,
    p_user_id TEXT,
    p_user_name TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, hyundai, mahindra
AS $$
DECLARE
    v_brand TEXT := lower(trim(COALESCE(p_brand, '')));
    v_brand_title TEXT;
    v_caller_email TEXT := lower(COALESCE(auth.jwt()->>'email', ''));
    v_si_qty INTEGER;
    v_si_ret INTEGER;
    v_si_part_no TEXT;
    v_si_part_name TEXT;
    v_si_mrp NUMERIC(12,2);
    v_sale_invoice_no TEXT;
    v_sale_cust_id UUID;
    v_sale_cust_name TEXT;
    v_sale_pending NUMERIC(12,2);
    v_sale_paid NUMERIC(12,2);
    v_sale_total NUMERIC(12,2);
    v_sale_ret_count INTEGER;
    v_inv_id UUID;
    v_inv_qty INTEGER;
    v_inv_after INTEGER;
    v_new_pending NUMERIC(12,2);
    v_new_paid NUMERIC(12,2);
    v_new_total NUMERIC(12,2);
    v_ret_id UUID := gen_random_uuid();
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_ret_out JSONB;
BEGIN
    IF v_brand NOT IN ('hyundai', 'mahindra') THEN
        RAISE EXCEPTION 'Invalid brand schema specified: %', p_brand;
    END IF;
    v_brand_title := CASE WHEN v_brand = 'hyundai' THEN 'Hyundai' ELSE 'Mahindra' END;

    IF v_caller_email <> '' AND NOT public.is_active_operator() THEN
        RAISE EXCEPTION 'Unauthorized operator';
    END IF;

    IF p_returned_qty <= 0 THEN
        RAISE EXCEPTION 'Returned quantity must be positive.';
    END IF;

    IF v_brand = 'hyundai' THEN
        SELECT quantity, returned_quantity, part_no, part_name, mrp
        INTO v_si_qty, v_si_ret, v_si_part_no, v_si_part_name, v_si_mrp
        FROM hyundai.sale_items WHERE id = p_sale_item_id AND sale_id = p_sale_id FOR UPDATE;

        SELECT invoice_no, customer_id, customer_name, pending_amount, paid_amount, total_amount, COALESCE(returned_items_count, 0)
        INTO v_sale_invoice_no, v_sale_cust_id, v_sale_cust_name, v_sale_pending, v_sale_paid, v_sale_total, v_sale_ret_count
        FROM hyundai.sales WHERE id = p_sale_id FOR UPDATE;
    ELSE
        SELECT quantity, returned_quantity, part_no, part_name, mrp
        INTO v_si_qty, v_si_ret, v_si_part_no, v_si_part_name, v_si_mrp
        FROM mahindra.sale_items WHERE id = p_sale_item_id AND sale_id = p_sale_id FOR UPDATE;

        SELECT invoice_no, customer_id, customer_name, pending_amount, paid_amount, total_amount, COALESCE(returned_items_count, 0)
        INTO v_sale_invoice_no, v_sale_cust_id, v_sale_cust_name, v_sale_pending, v_sale_paid, v_sale_total, v_sale_ret_count
        FROM mahindra.sales WHERE id = p_sale_id FOR UPDATE;
    END IF;

    IF v_si_qty IS NULL OR v_sale_cust_id IS NULL THEN
        RAISE EXCEPTION 'Sale item or parent sale not found.';
    END IF;

    IF p_returned_qty > (v_si_qty - COALESCE(v_si_ret, 0)) THEN
        RAISE EXCEPTION 'Cannot return % pcs. Maximum returnable left is %.', p_returned_qty, (v_si_qty - COALESCE(v_si_ret, 0));
    END IF;

    IF v_sale_pending > 0 THEN
        IF v_sale_pending >= p_refund_amount THEN
            v_new_pending := v_sale_pending - p_refund_amount;
            v_new_paid := v_sale_paid;
        ELSE
            v_new_pending := 0;
            v_new_paid := GREATEST(0, v_sale_paid - (p_refund_amount - v_sale_pending));
        END IF;
    ELSE
        v_new_pending := 0;
        v_new_paid := GREATEST(0, v_sale_paid - p_refund_amount);
    END IF;
    v_new_total := GREATEST(0, v_sale_total - p_refund_amount);

    IF v_brand = 'hyundai' THEN
        UPDATE hyundai.sale_items SET returned_quantity = COALESCE(returned_quantity, 0) + p_returned_qty WHERE id = p_sale_item_id;
        UPDATE hyundai.sales SET pending_amount = v_new_pending, paid_amount = v_new_paid, total_amount = v_new_total, has_return = true, returned_items_count = v_sale_ret_count + p_returned_qty WHERE id = p_sale_id;

        SELECT id, quantity INTO v_inv_id, v_inv_qty FROM hyundai.inventory WHERE lower(trim(part_no)) = lower(trim(v_si_part_no)) FOR UPDATE;
        IF v_inv_id IS NOT NULL THEN
            v_inv_after := v_inv_qty + p_returned_qty;
            UPDATE hyundai.inventory SET quantity = v_inv_after, is_active = true, archived_at = NULL, updated_at = v_now WHERE id = v_inv_id;
            INSERT INTO hyundai.inventory_movements (
                part_id, part_no, part_name, movement_type, quantity_change, quantity_before, quantity_after,
                reference_type, reference_id, reference_item_id, operation_id, created_by, notes, created_at
            ) VALUES (
                v_inv_id, v_si_part_no, v_si_part_name, 'sale_return', p_returned_qty, v_inv_qty, v_inv_after,
                'return', v_ret_id::TEXT, p_sale_item_id::TEXT, v_ret_id::TEXT, COALESCE(p_user_name, 'Staff'),
                'Returned ' || p_returned_qty || 'x for invoice ' || COALESCE(v_sale_invoice_no, p_sale_id::TEXT), v_now
            );
        END IF;

        INSERT INTO hyundai.returns (
            id, sale_id, sale_item_id, customer_id, customer_name, part_no, part_name,
            returned_quantity, unit_price, refund_amount, payment_treatment, return_date, notes, created_by, created_at
        ) VALUES (
            v_ret_id, p_sale_id, p_sale_item_id, v_sale_cust_id, v_sale_cust_name, v_si_part_no, v_si_part_name,
            p_returned_qty, v_si_mrp, p_refund_amount, COALESCE(p_payment_treatment, 'Refund Paid (Cash/UPI)'), v_now, p_notes, COALESCE(p_user_name, 'Staff'), v_now
        );
    ELSE
        UPDATE mahindra.sale_items SET returned_quantity = COALESCE(returned_quantity, 0) + p_returned_qty WHERE id = p_sale_item_id;
        UPDATE mahindra.sales SET pending_amount = v_new_pending, paid_amount = v_new_paid, total_amount = v_new_total, has_return = true, returned_items_count = v_sale_ret_count + p_returned_qty WHERE id = p_sale_id;

        SELECT id, quantity INTO v_inv_id, v_inv_qty FROM mahindra.inventory WHERE lower(trim(part_no)) = lower(trim(v_si_part_no)) FOR UPDATE;
        IF v_inv_id IS NOT NULL THEN
            v_inv_after := v_inv_qty + p_returned_qty;
            UPDATE mahindra.inventory SET quantity = v_inv_after, is_active = true, archived_at = NULL, updated_at = v_now WHERE id = v_inv_id;
            INSERT INTO mahindra.inventory_movements (
                part_id, part_no, part_name, movement_type, quantity_change, quantity_before, quantity_after,
                reference_type, reference_id, reference_item_id, operation_id, created_by, notes, created_at
            ) VALUES (
                v_inv_id, v_si_part_no, v_si_part_name, 'sale_return', p_returned_qty, v_inv_qty, v_inv_after,
                'return', v_ret_id::TEXT, p_sale_item_id::TEXT, v_ret_id::TEXT, COALESCE(p_user_name, 'Staff'),
                'Returned ' || p_returned_qty || 'x for invoice ' || COALESCE(v_sale_invoice_no, p_sale_id::TEXT), v_now
            );
        END IF;

        INSERT INTO mahindra.returns (
            id, sale_id, sale_item_id, customer_id, customer_name, part_no, part_name,
            returned_quantity, unit_price, refund_amount, payment_treatment, return_date, notes, created_by, created_at
        ) VALUES (
            v_ret_id, p_sale_id, p_sale_item_id, v_sale_cust_id, v_sale_cust_name, v_si_part_no, v_si_part_name,
            p_returned_qty, v_si_mrp, p_refund_amount, COALESCE(p_payment_treatment, 'Refund Paid (Cash/UPI)'), v_now, p_notes, COALESCE(p_user_name, 'Staff'), v_now
        );
    END IF;

    INSERT INTO public.customer_ledger (
        customer_id, customer_name, brand, date, entry_type, reference_no, debit, credit, balance, payment_mode, notes, created_by, created_at
    ) VALUES (
        v_sale_cust_id, v_sale_cust_name, v_brand_title, v_now,
        CASE WHEN p_payment_treatment = 'Kept in Customer Ledger (Credit)' THEN 'Item Return Credit' ELSE 'Item Return Refund' END,
        COALESCE(v_sale_invoice_no, substr(p_sale_id::TEXT, 1, 8)),
        0, p_refund_amount, 0,
        CASE WHEN p_payment_treatment = 'Kept in Customer Ledger (Credit)' THEN 'Ledger Credit' ELSE 'Cash/UPI Refund' END,
        'Returned ' || p_returned_qty || 'x ' || v_si_part_no || ' (' || COALESCE(p_payment_treatment, '') || ')',
        COALESCE(p_user_name, 'Staff'), v_now
    );

    INSERT INTO public.transaction_logs (
        user_id, user_name, action_type, module_name, description, old_data, new_data, created_at
    ) VALUES (
        COALESCE(p_user_id, 'system'),
        COALESCE(p_user_name, 'Staff'),
        'Sale Return',
        'Returns',
        'Processed return for ' || COALESCE(v_sale_invoice_no, p_sale_id::TEXT) || ': Returned ' || p_returned_qty || 'x ' || v_si_part_no,
        jsonb_build_object('sale_id', p_sale_id, 'sale_item_id', p_sale_item_id, 'previous_returned', v_si_ret),
        jsonb_build_object('return_id', v_ret_id, 'returned_quantity', p_returned_qty, 'refund_amount', p_refund_amount),
        v_now
    );

    v_ret_out := jsonb_build_object(
        'id', v_ret_id,
        'sale_id', p_sale_id,
        'sale_item_id', p_sale_item_id,
        'customer_id', v_sale_cust_id,
        'customer_name', v_sale_cust_name,
        'part_no', v_si_part_no,
        'part_name', v_si_part_name,
        'returned_quantity', p_returned_qty,
        'unit_price', v_si_mrp,
        'refund_amount', p_refund_amount,
        'payment_treatment', p_payment_treatment,
        'return_date', v_now,
        'notes', p_notes,
        'created_by', COALESCE(p_user_name, 'Staff'),
        'created_at', v_now
    );
    RETURN v_ret_out;
END;
$$;

-- 8. ATOMIC UNDO SALE RPC
CREATE OR REPLACE FUNCTION public.undo_sale_atomic(
    p_brand TEXT,
    p_sale_id UUID,
    p_user_id TEXT,
    p_user_name TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, hyundai, mahindra
AS $$
DECLARE
    v_brand TEXT := lower(trim(COALESCE(p_brand, '')));
    v_caller_email TEXT := lower(COALESCE(auth.jwt()->>'email', ''));
    v_sale_row JSONB;
    v_item RECORD;
    v_inv_id UUID;
    v_inv_qty INTEGER;
    v_restore_qty INTEGER;
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_total_restored INTEGER := 0;
    v_customer_name TEXT;
    v_invoice_no TEXT;
BEGIN
    IF v_brand NOT IN ('hyundai', 'mahindra') THEN
        RAISE EXCEPTION 'Invalid brand schema specified: %', p_brand;
    END IF;

    IF v_caller_email <> '' AND NOT public.is_owner_or_admin() THEN
        RAISE EXCEPTION 'Only Owner or Admin can undo sales.';
    END IF;

    IF v_brand = 'hyundai' THEN
        SELECT to_jsonb(s.*), s.customer_name, s.invoice_no
        INTO v_sale_row, v_customer_name, v_invoice_no
        FROM hyundai.sales s WHERE s.id = p_sale_id FOR UPDATE;
    ELSE
        SELECT to_jsonb(s.*), s.customer_name, s.invoice_no
        INTO v_sale_row, v_customer_name, v_invoice_no
        FROM mahindra.sales s WHERE s.id = p_sale_id FOR UPDATE;
    END IF;

    IF v_sale_row IS NULL THEN
        RAISE EXCEPTION 'Sale ID % not found.', p_sale_id;
    END IF;

    IF v_brand = 'hyundai' THEN
        FOR v_item IN SELECT * FROM hyundai.sale_items WHERE sale_id = p_sale_id FOR UPDATE LOOP
            v_restore_qty := GREATEST(0, v_item.quantity - COALESCE(v_item.returned_quantity, 0));
            SELECT id, quantity INTO v_inv_id, v_inv_qty
            FROM hyundai.inventory WHERE lower(trim(part_no)) = lower(trim(v_item.part_no)) FOR UPDATE;
            IF v_inv_id IS NULL THEN
                RAISE EXCEPTION 'Part number % from sale not found in inventory. Cannot undo.', v_item.part_no;
            END IF;
            IF v_restore_qty > 0 THEN
                UPDATE hyundai.inventory
                SET quantity = v_inv_qty + v_restore_qty, is_active = true, archived_at = NULL, updated_at = v_now
                WHERE id = v_inv_id;

                INSERT INTO hyundai.inventory_movements (
                    part_id, part_no, part_name, movement_type, quantity_change, quantity_before, quantity_after,
                    reference_type, reference_id, reference_item_id, operation_id, created_by, notes, created_at
                ) VALUES (
                    v_inv_id, v_item.part_no, v_item.part_name, 'sale_undo', v_restore_qty, v_inv_qty, v_inv_qty + v_restore_qty,
                    'sale', p_sale_id::TEXT, v_item.id::TEXT, p_sale_id::TEXT, COALESCE(p_user_name, 'Admin'),
                    'Restored stock on Undo Sale ' || COALESCE(v_invoice_no, p_sale_id::TEXT), v_now
                ) ON CONFLICT DO NOTHING;
            END IF;
            v_total_restored := v_total_restored + v_restore_qty;
        END LOOP;

        DELETE FROM hyundai.returns WHERE sale_id = p_sale_id;
        DELETE FROM hyundai.sale_items WHERE sale_id = p_sale_id;
        DELETE FROM hyundai.sales WHERE id = p_sale_id;
    ELSE
        FOR v_item IN SELECT * FROM mahindra.sale_items WHERE sale_id = p_sale_id FOR UPDATE LOOP
            v_restore_qty := GREATEST(0, v_item.quantity - COALESCE(v_item.returned_quantity, 0));
            SELECT id, quantity INTO v_inv_id, v_inv_qty
            FROM mahindra.inventory WHERE lower(trim(part_no)) = lower(trim(v_item.part_no)) FOR UPDATE;
            IF v_inv_id IS NULL THEN
                RAISE EXCEPTION 'Part number % from sale not found in inventory. Cannot undo.', v_item.part_no;
            END IF;
            IF v_restore_qty > 0 THEN
                UPDATE mahindra.inventory
                SET quantity = v_inv_qty + v_restore_qty, is_active = true, archived_at = NULL, updated_at = v_now
                WHERE id = v_inv_id;

                INSERT INTO mahindra.inventory_movements (
                    part_id, part_no, part_name, movement_type, quantity_change, quantity_before, quantity_after,
                    reference_type, reference_id, reference_item_id, operation_id, created_by, notes, created_at
                ) VALUES (
                    v_inv_id, v_item.part_no, v_item.part_name, 'sale_undo', v_restore_qty, v_inv_qty, v_inv_qty + v_restore_qty,
                    'sale', p_sale_id::TEXT, v_item.id::TEXT, p_sale_id::TEXT, COALESCE(p_user_name, 'Admin'),
                    'Restored stock on Undo Sale ' || COALESCE(v_invoice_no, p_sale_id::TEXT), v_now
                ) ON CONFLICT DO NOTHING;
            END IF;
            v_total_restored := v_total_restored + v_restore_qty;
        END LOOP;

        DELETE FROM mahindra.returns WHERE sale_id = p_sale_id;
        DELETE FROM mahindra.sale_items WHERE sale_id = p_sale_id;
        DELETE FROM mahindra.sales WHERE id = p_sale_id;
    END IF;

    INSERT INTO public.transaction_logs (
        user_id, user_name, action_type, module_name, description, old_data, new_data, created_at
    ) VALUES (
        COALESCE(p_user_id, 'system'),
        COALESCE(p_user_name, 'Admin'),
        'Undo Sale',
        'Sales',
        'Undid sale invoice ' || COALESCE(v_invoice_no, p_sale_id::TEXT) || ' for ' || COALESCE(v_customer_name, 'Customer') || '. Restored ' || v_total_restored || ' units to inventory.',
        v_sale_row,
        NULL,
        v_now
    );

    RETURN jsonb_build_object('sale_id', p_sale_id, 'restored_units', v_total_restored);
END;
$$;

-- 9. IDEMPOTENT OWNER-ONLY HISTORICAL STOCK RECONCILIATION RPC
-- Prevents duplicate or concurrent stock deductions via advisory locks,
-- FOR UPDATE row locking, inventory_movements verification, and unique ledger constraints.
CREATE OR REPLACE FUNCTION public.apply_stock_reconciliation_batch(
    p_run_id UUID,
    p_brand TEXT,
    p_operator_id TEXT,
    p_operator_name TEXT,
    p_entries JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, hyundai, mahindra
AS $$
DECLARE
    v_brand TEXT := lower(trim(COALESCE(p_brand, '')));
    v_brand_title TEXT;
    v_caller_email TEXT := lower(COALESCE(auth.jwt()->>'email', ''));
    v_entry JSONB;
    v_sale_id UUID;
    v_sale_item_id UUID;
    v_invoice_no TEXT;
    v_part_no TEXT;
    v_part_name TEXT;
    v_action TEXT;
    v_deduct_qty INTEGER;
    v_item_payload JSONB;
    v_inv_id UUID;
    v_inv_qty INTEGER;
    v_inv_after INTEGER;
    v_already_applied BOOLEAN;
    v_mov_exists BOOLEAN;
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_results JSONB := '[]'::JSONB;
    v_applied_count INTEGER := 0;
    v_skipped_dup INTEGER := 0;
    v_skipped_neg INTEGER := 0;
BEGIN
    IF v_brand NOT IN ('hyundai', 'mahindra') THEN
        RAISE EXCEPTION 'Invalid brand schema specified: %', p_brand;
    END IF;
    v_brand_title := CASE WHEN v_brand = 'hyundai' THEN 'Hyundai' ELSE 'Mahindra' END;

    -- Strictly Owner-only enforcement when executed via authenticated session
    IF v_caller_email <> '' AND NOT public.is_owner() THEN
        RAISE EXCEPTION 'Access denied: Only Owners can apply historical stock recovery.';
    END IF;

    -- Lock the run record if it exists to coordinate concurrent calls
    PERFORM 1 FROM public.stock_reconciliation_runs WHERE id = p_run_id FOR UPDATE;

    FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries) LOOP
        v_sale_id := (v_entry->>'sale_id')::UUID;
        v_sale_item_id := (v_entry->>'sale_item_id')::UUID;
        v_invoice_no := COALESCE(v_entry->>'invoice_no', '');
        v_part_no := trim(COALESCE(v_entry->>'part_no', ''));
        v_part_name := COALESCE(v_entry->>'part_name', v_part_no);
        v_action := COALESCE(v_entry->>'action_type', 'DEDUCT_STOCK');
        v_deduct_qty := COALESCE((v_entry->>'adjustment_qty')::INTEGER, 0);
        v_item_payload := v_entry->'sale_item';

        -- Transaction-scoped advisory lock per (brand, sale_id, sale_item_id) eliminates race conditions
        PERFORM pg_advisory_xact_lock(hashtext(v_brand_title || ':' || v_sale_id::TEXT || ':' || v_sale_item_id::TEXT));

        -- 1. Check persistent recovery ledger FIRST
        SELECT EXISTS (
            SELECT 1 FROM public.stock_reconciliation_entries
            WHERE brand = v_brand_title
              AND sale_id = v_sale_id::TEXT
              AND sale_item_id = v_sale_item_id::TEXT
              AND status = 'applied'
              AND (
                  action_type = v_action
                  OR (v_deduct_qty > 0 AND adjustment_qty > 0)
              )
        ) INTO v_already_applied;

        IF v_already_applied THEN
            v_skipped_dup := v_skipped_dup + 1;
            v_results := v_results || jsonb_build_object(
                'sale_id', v_sale_id,
                'sale_item_id', v_sale_item_id,
                'part_no', v_part_no,
                'status', 'skipped_already_recovered',
                'adjustment_qty', 0
            );
            CONTINUE;
        END IF;

        -- 2. Restore missing sale_items row if needed (preserving original sale_id/item_id & financial amounts)
        IF v_action IN ('RECOVER_ITEMS', 'RECOVER_AND_DEDUCT') AND v_item_payload IS NOT NULL THEN
            IF v_brand = 'hyundai' THEN
                INSERT INTO hyundai.sale_items (
                    id, sale_id, part_no, part_name, quantity, mrp,
                    is_net_price, net_price, discount_percentage, final_amount, returned_quantity, created_at
                ) VALUES (
                    v_sale_item_id,
                    v_sale_id,
                    COALESCE(NULLIF(v_item_payload->>'part_no', ''), v_part_no),
                    COALESCE(NULLIF(v_item_payload->>'part_name', ''), v_part_name),
                    GREATEST(1, COALESCE((v_item_payload->>'quantity')::INTEGER, 1)),
                    COALESCE((v_item_payload->>'mrp')::NUMERIC(12,2), 0),
                    COALESCE((v_item_payload->>'is_net_price')::BOOLEAN, false),
                    CASE WHEN v_item_payload ? 'net_price' AND NULLIF(v_item_payload->>'net_price', '') IS NOT NULL THEN (v_item_payload->>'net_price')::NUMERIC(12,2) ELSE NULL END,
                    COALESCE((v_item_payload->>'discount_percentage')::NUMERIC(5,2), 0),
                    COALESCE((v_item_payload->>'final_amount')::NUMERIC(12,2), 0),
                    COALESCE((v_item_payload->>'returned_quantity')::INTEGER, 0),
                    COALESCE(NULLIF(v_item_payload->>'created_at', '')::TIMESTAMPTZ, v_now)
                ) ON CONFLICT (id) DO NOTHING;
            ELSE
                INSERT INTO mahindra.sale_items (
                    id, sale_id, part_no, part_name, quantity, mrp,
                    is_net_price, net_price, discount_percentage, final_amount, returned_quantity, created_at
                ) VALUES (
                    v_sale_item_id,
                    v_sale_id,
                    COALESCE(NULLIF(v_item_payload->>'part_no', ''), v_part_no),
                    COALESCE(NULLIF(v_item_payload->>'part_name', ''), v_part_name),
                    GREATEST(1, COALESCE((v_item_payload->>'quantity')::INTEGER, 1)),
                    COALESCE((v_item_payload->>'mrp')::NUMERIC(12,2), 0),
                    COALESCE((v_item_payload->>'is_net_price')::BOOLEAN, false),
                    CASE WHEN v_item_payload ? 'net_price' AND NULLIF(v_item_payload->>'net_price', '') IS NOT NULL THEN (v_item_payload->>'net_price')::NUMERIC(12,2) ELSE NULL END,
                    COALESCE((v_item_payload->>'discount_percentage')::NUMERIC(5,2), 0),
                    COALESCE((v_item_payload->>'final_amount')::NUMERIC(12,2), 0),
                    COALESCE((v_item_payload->>'returned_quantity')::INTEGER, 0),
                    COALESCE(NULLIF(v_item_payload->>'created_at', '')::TIMESTAMPTZ, v_now)
                ) ON CONFLICT (id) DO NOTHING;
            END IF;
        END IF;

        -- 3. Deduct confirmed missing stock if applicable (never allow silent negative inventory)
        v_inv_id := NULL;
        IF v_action IN ('DEDUCT_STOCK', 'RECOVER_AND_DEDUCT') AND v_deduct_qty > 0 THEN
            IF v_brand = 'hyundai' THEN
                SELECT EXISTS (
                    SELECT 1 FROM hyundai.inventory_movements
                    WHERE reference_id = v_sale_id::TEXT
                      AND reference_item_id = v_sale_item_id::TEXT
                      AND movement_type IN ('sale', 'historical_recovery')
                ) INTO v_mov_exists;
            ELSE
                SELECT EXISTS (
                    SELECT 1 FROM mahindra.inventory_movements
                    WHERE reference_id = v_sale_id::TEXT
                      AND reference_item_id = v_sale_item_id::TEXT
                      AND movement_type IN ('sale', 'historical_recovery')
                ) INTO v_mov_exists;
            END IF;

            IF v_mov_exists THEN
                v_skipped_dup := v_skipped_dup + 1;
                v_results := v_results || jsonb_build_object(
                    'sale_id', v_sale_id,
                    'sale_item_id', v_sale_item_id,
                    'part_no', v_part_no,
                    'status', 'skipped_already_recovered',
                    'adjustment_qty', 0
                );
                CONTINUE;
            END IF;

            IF v_brand = 'hyundai' THEN
                SELECT id, quantity INTO v_inv_id, v_inv_qty
                FROM hyundai.inventory WHERE lower(trim(part_no)) = lower(v_part_no) FOR UPDATE;
            ELSE
                SELECT id, quantity INTO v_inv_id, v_inv_qty
                FROM mahindra.inventory WHERE lower(trim(part_no)) = lower(v_part_no) FOR UPDATE;
            END IF;

            IF v_inv_id IS NULL OR v_inv_qty < v_deduct_qty THEN
                INSERT INTO public.stock_reconciliation_entries (
                    run_id, brand, sale_id, sale_item_id, invoice_no, part_id, part_no, part_name,
                    adjustment_qty, action_type, status, operator_id, operator_name, notes, created_at
                ) VALUES (
                    p_run_id, v_brand_title, v_sale_id::TEXT, v_sale_item_id::TEXT, v_invoice_no,
                    v_inv_id::TEXT, v_part_no, v_part_name, v_deduct_qty, v_action, 'skipped_insufficient_stock',
                    p_operator_id, p_operator_name,
                    CASE WHEN v_inv_id IS NULL THEN 'Part missing from inventory'
                         ELSE 'Would cause negative stock (current: ' || v_inv_qty || ', deduct: ' || v_deduct_qty || ')' END,
                    v_now
                );
                v_skipped_neg := v_skipped_neg + 1;
                v_results := v_results || jsonb_build_object(
                    'sale_id', v_sale_id,
                    'sale_item_id', v_sale_item_id,
                    'part_no', v_part_no,
                    'status', 'skipped_insufficient_stock',
                    'adjustment_qty', 0
                );
                CONTINUE;
            END IF;

            v_inv_after := v_inv_qty - v_deduct_qty;

            IF v_brand = 'hyundai' THEN
                UPDATE hyundai.inventory
                SET quantity = v_inv_after, updated_at = v_now
                WHERE id = v_inv_id;

                INSERT INTO hyundai.inventory_movements (
                    part_id, part_no, part_name, movement_type, quantity_change, quantity_before, quantity_after,
                    reference_type, reference_id, reference_item_id, operation_id, created_by, created_by_role, notes, created_at
                ) VALUES (
                    v_inv_id, v_part_no, v_part_name, 'historical_recovery', -v_deduct_qty, v_inv_qty, v_inv_after,
                    'reconciliation', v_sale_id::TEXT, v_sale_item_id::TEXT, p_run_id::TEXT, p_operator_name, 'Owner',
                    'Historical recovery for invoice ' || v_invoice_no, v_now
                );
            ELSE
                UPDATE mahindra.inventory
                SET quantity = v_inv_after, updated_at = v_now
                WHERE id = v_inv_id;

                INSERT INTO mahindra.inventory_movements (
                    part_id, part_no, part_name, movement_type, quantity_change, quantity_before, quantity_after,
                    reference_type, reference_id, reference_item_id, operation_id, created_by, created_by_role, notes, created_at
                ) VALUES (
                    v_inv_id, v_part_no, v_part_name, 'historical_recovery', -v_deduct_qty, v_inv_qty, v_inv_after,
                    'reconciliation', v_sale_id::TEXT, v_sale_item_id::TEXT, p_run_id::TEXT, p_operator_name, 'Owner',
                    'Historical recovery for invoice ' || v_invoice_no, v_now
                );
            END IF;
        END IF;

        -- 4. Record entry in permanent recovery ledger in the exact same transaction
        INSERT INTO public.stock_reconciliation_entries (
            run_id, brand, sale_id, sale_item_id, invoice_no, part_id, part_no, part_name,
            adjustment_qty, action_type, status, operator_id, operator_name, notes, created_at
        ) VALUES (
            p_run_id, v_brand_title, v_sale_id::TEXT, v_sale_item_id::TEXT, v_invoice_no,
            v_inv_id::TEXT, v_part_no, v_part_name, COALESCE(v_deduct_qty, 0), v_action, 'applied',
            p_operator_id, p_operator_name,
            COALESCE(v_entry->>'notes', 'Recovered under run ' || p_run_id::TEXT),
            v_now
        );

        v_applied_count := v_applied_count + 1;
        v_results := v_results || jsonb_build_object(
            'sale_id', v_sale_id,
            'sale_item_id', v_sale_item_id,
            'part_no', v_part_no,
            'status', 'applied',
            'adjustment_qty', COALESCE(v_deduct_qty, 0)
        );
    END LOOP;

    RETURN jsonb_build_object(
        'run_id', p_run_id,
        'applied_count', v_applied_count,
        'skipped_duplicate_count', v_skipped_dup,
        'skipped_insufficient_stock_count', v_skipped_neg,
        'results', v_results
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_sale_atomic(TEXT, JSONB, JSONB, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.process_return_atomic(TEXT, UUID, UUID, INTEGER, NUMERIC, TEXT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.undo_sale_atomic(TEXT, UUID, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_stock_reconciliation_batch(UUID, TEXT, TEXT, TEXT, JSONB) TO authenticated;
GRANT ALL ON public.stock_reconciliation_runs TO authenticated, service_role;
GRANT ALL ON public.stock_reconciliation_entries TO authenticated, service_role;
GRANT ALL ON hyundai.inventory_movements TO authenticated, service_role;
GRANT ALL ON mahindra.inventory_movements TO authenticated, service_role;
