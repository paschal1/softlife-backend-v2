import type { ColumnType, Generated } from 'kysely';

/** Built-in role types a new staff member can be given by type (custom roles are given by id). */
export const ROLES = ['owner', 'manager', 'cashier', 'driver'] as const;
/** A staff member's role type: one of the built-ins, or a custom role. */
export type Role = (typeof ROLES)[number] | 'custom';

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

// Timestamps come back from node-postgres as Date objects.
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type TimestampWithDefault = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

// jsonb is always written as a JSON string (JSON.stringify). node-postgres would otherwise
// turn JS arrays into Postgres arrays, which silently corrupts JSON array payloads.
type Jsonb = ColumnType<JsonValue, string, string>;
type NullableJsonb = ColumnType<JsonValue | null, string | null | undefined, string | null>;

export interface OrganizationsTable {
  id: string;
  name: string;
  country_code: Generated<string>;
  currency: Generated<string>;
  timezone: Generated<string>;
  enabled_modules: Generated<string[]>;
  status: Generated<'active' | 'suspended'>;
  eod_variance_alert_kobo: Generated<number>;
  credit_limit_mode: Generated<'soft' | 'hard'>;
  default_credit_limit_kobo: number | null;
  enabled_order_types: Generated<OrderType[]>;
  /** Local hour (0-23, in the business's timezone) when the daily digest goes out. */
  daily_digest_hour: Generated<number>;
  approval_rules: ColumnType<JsonValue, string | undefined, string>;
  /** Days to pay for credit, unless the customer has their own terms. Null = no due date. */
  default_credit_terms_days: number | null;
  order_deposit_percent: Generated<number>;
  production_stages: Generated<string[]>;
  costing_method: Generated<CostingMethod>;
  default_expiry_warning_days: Generated<number>;
  phone: string | null;
  email: string | null;
  address: string | null;
  business_type: Generated<BusinessType>;
  logo_key: string | null;
  language: Generated<string>;
  enabled_payment_methods: Generated<SalePaymentMethod[]>;
  wallet_cash_topups: Generated<boolean>;
  receipt_settings: ColumnType<JsonValue, string | undefined, string>;
  required_fields: ColumnType<JsonValue, string | undefined, string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface LocationsTable {
  id: string;
  organization_id: string;
  name: string;
  address: string | null;
  phone: string | null;
  is_active: Generated<boolean>;
  late_close_buffer_minutes: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface UsersTable {
  id: string;
  organization_id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  /** The role's type, kept in step with role_id by the database. */
  role: Role;
  /** Filled in by the database from `role` when not given. */
  role_id: ColumnType<string, string | undefined, string>;
  password_hash: string | null;
  pin_hash: string | null;
  default_location_id: string | null;
  is_active: Generated<boolean>;
  pin_failed_attempts: Generated<number>;
  pin_locked_until: NullableTimestamp;
  last_login_at: NullableTimestamp;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface AuthSessionsTable {
  id: string;
  organization_id: string;
  user_id: string;
  family_id: string;
  kind: 'password' | 'pin';
  token_hash: string;
  expires_at: Timestamp;
  revoked_at: NullableTimestamp;
  replaced_by: string | null;
  user_agent: string | null;
  created_at: Generated<Date>;
}

export interface OutboxEventsTable {
  id: string;
  organization_id: string;
  location_id: string | null;
  actor_id: string | null;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Jsonb;
  occurred_at: Timestamp;
  created_at: Generated<Date>;
  published_at: NullableTimestamp;
  attempts: Generated<number>;
  next_attempt_at: TimestampWithDefault;
  last_error: string | null;
  dead_lettered_at: NullableTimestamp;
}

export interface AuditLogTable {
  id: string;
  event_id: string;
  organization_id: string;
  location_id: string | null;
  actor_id: string | null;
  action_type: string;
  entity_type: string;
  entity_id: string;
  before_state: NullableJsonb;
  after_state: NullableJsonb;
  occurred_at: Timestamp;
  recorded_at: Generated<Date>;
}

export interface RegistersTable {
  id: string;
  organization_id: string;
  location_id: string;
  name: string;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type RegisterSessionStatus = 'open' | 'closed';

export interface RegisterSessionsTable {
  id: string;
  organization_id: string;
  register_id: string;
  location_id: string;
  user_id: string;
  status: Generated<RegisterSessionStatus>;
  opening_float_kobo: number;
  opened_at: Generated<Date>;
  closed_at: NullableTimestamp;
  closed_by: string | null;
  expected_cash_kobo: number | null;
  counted_cash_kobo: number | null;
  variance_kobo: number | null;
  variance_flagged: Generated<boolean>;
  closing_note: string | null;
}

export const CASH_MOVEMENT_KINDS = [
  'opening_float',
  'pay_in',
  'pay_out',
  'cash_sale',
  'cash_refund',
  'wallet_top_up',
  'debt_repayment',
  'delivery_cash',
] as const;
export type CashMovementKind = (typeof CASH_MOVEMENT_KINDS)[number];

export interface RegisterCashMovementsTable {
  id: string;
  organization_id: string;
  register_session_id: string;
  kind: CashMovementKind;
  /** Signed: negative = cash out of the till. */
  amount_kobo: number;
  reason: string | null;
  reference_type: string | null;
  reference_id: string | null;
  created_by: string;
  created_at: Generated<Date>;
}

export interface ProductsTable {
  id: string;
  organization_id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  category: string | null;
  unit: Generated<string>;
  selling_price_kobo: number;
  wholesale_price_kobo: number | null;
  cost_price_kobo: Generated<number>;
  tracks_stock: Generated<boolean>;
  reorder_level: number | null;
  is_active: Generated<boolean>;
  item_type: Generated<ItemType>;
  is_sellable: Generated<boolean>;
  is_purchasable: Generated<boolean>;
  tracks_batches: Generated<boolean>;
  expiry_warning_days: number | null;
  /** Weighted average cost per base unit, minor units (numeric: may hold fractions). */
  average_cost: ColumnType<string, string | number | undefined, string | number>;
  purchase_unit_id: string | null;
  display_unit_id: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Read-only for the API: maintained by a trigger on stock_movements. */
export interface StockLevelsTable {
  organization_id: string;
  location_id: string;
  product_id: string;
  quantity: number;
  updated_at: Generated<Date>;
}

export const STOCK_MOVEMENT_TYPES = [
  'opening',
  'purchase',
  'sale',
  'sale_reversal',
  'wastage',
  'correction',
  'stock_count',
  'transfer_out',
  'transfer_in',
  'delivery_return',
  'condition_change',
  'supplier_return',
  'job_use',
] as const;
export type StockMovementType = (typeof STOCK_MOVEMENT_TYPES)[number];

export interface StockMovementsTable {
  id: string;
  organization_id: string;
  batch_id: string;
  product_id: string;
  location_id: string;
  type: StockMovementType;
  /** Signed: negative = stock out. */
  quantity_delta: number;
  unit_cost_kobo: number | null;
  reason: string | null;
  reference_type: string | null;
  reference_id: string | null;
  created_by: string | null;
  lot_id: string | null;
  condition: Generated<StockCondition>;
  cost_kobo: number | null;
  created_at: Generated<Date>;
}

export const CUSTOMER_TYPES = ['retail', 'wholesale', 'vip', 'staff'] as const;
export type CustomerType = (typeof CUSTOMER_TYPES)[number];

export interface CustomersTable {
  id: string;
  organization_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  type: Generated<CustomerType>;
  address: string | null;
  credit_limit_kobo: number | null;
  credit_terms_days: number | null;
  notes: string | null;
  is_active: Generated<boolean>;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Read-only for the API: maintained by a trigger on wallet_transactions. */
export interface CustomerWalletsTable {
  organization_id: string;
  customer_id: string;
  balance_kobo: number;
  updated_at: Generated<Date>;
}

export const WALLET_TRANSACTION_TYPES = ['top_up', 'payment', 'refund', 'adjustment'] as const;
export type WalletTransactionType = (typeof WALLET_TRANSACTION_TYPES)[number];
export const PAYMENT_METHODS_IN = ['cash', 'transfer'] as const;
export type MoneyInMethod = (typeof PAYMENT_METHODS_IN)[number];

export interface WalletTransactionsTable {
  id: string;
  organization_id: string;
  customer_id: string;
  type: WalletTransactionType;
  /** Signed: negative = money out of the wallet. */
  amount_kobo: number;
  method: MoneyInMethod | null;
  /** Bank transfer reference. */
  reference: string | null;
  reason: string | null;
  reference_type: string | null;
  reference_id: string | null;
  register_session_id: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
}

export const COSTING_METHODS = ['weighted_average', 'fifo', 'lifo'] as const;
export type CostingMethod = (typeof COSTING_METHODS)[number];
export const ITEM_TYPES = ['raw_material', 'intermediate', 'finished', 'resale', 'returnable', 'service'] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const STOCK_CONDITIONS = ['available', 'damaged', 'quarantine'] as const;
export type StockCondition = (typeof STOCK_CONDITIONS)[number];
export const LOT_SOURCES = ['opening', 'purchase', 'adjustment', 'transfer', 'return', 'production', 'legacy'] as const;
export type LotSource = (typeof LOT_SOURCES)[number];

export const BUSINESS_TYPES = ['water_production', 'pharmacy', 'retail_shop', 'distributor', 'other'] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const ORDER_TYPES = ['walk_in', 'delivery', 'credit', 'pre_order', 'wholesale'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];
export const SALE_PAYMENT_METHODS = ['cash', 'transfer', 'card', 'mobile_money', 'wallet', 'credit', 'pay_on_delivery'] as const;
export type SalePaymentMethod = (typeof SALE_PAYMENT_METHODS)[number];

export interface DocumentCountersTable {
  organization_id: string;
  name: string;
  last_value: number;
}

export interface SalesTable {
  id: string;
  organization_id: string;
  number: number;
  location_id: string;
  register_id: string;
  register_session_id: string;
  cashier_id: string;
  customer_id: string | null;
  order_type: OrderType;
  status: Generated<'completed' | 'voided'>;
  subtotal_kobo: number;
  discount_kobo: Generated<number>;
  total_kobo: number;
  paid_kobo: number;
  credit_kobo: Generated<number>;
  change_kobo: Generated<number>;
  delivery_address: string | null;
  /** 'YYYY-MM-DD' (see pg-types.ts). */
  delivery_date: string | null;
  delivery_driver_id: string | null;
  note: string | null;
  approved_by: string | null;
  approval_reasons: string[] | null;
  occurred_at: Timestamp;
  created_at: Generated<Date>;
  voided_at: NullableTimestamp;
  voided_by: string | null;
  void_reason: string | null;
  void_approved_by: string | null;
  /** Amount to be collected on delivery or pickup. */
  cod_kobo: Generated<number>;
  /** Tax added at checkout (part of the total). */
  tax_kobo: Generated<number>;
  /** Tax already inside the prices (for receipts and reports). */
  tax_included_kobo: Generated<number>;
  /** Cost of goods sold (null for sales made before costing existed). */
  cost_kobo: number | null;
  fulfilment: 'delivery' | 'pickup' | null;
}

export interface SaleItemsTable {
  id: string;
  organization_id: string;
  sale_id: string;
  line_no: number;
  product_id: string;
  product_name: string;
  unit: string;
  quantity: number;
  unit_price_kobo: number;
  discount_kobo: Generated<number>;
  line_total_kobo: number;
  product_unit_id: string | null;
  unit_factor: Generated<number>;
  cost_kobo: number | null;
}

export interface SalePaymentsTable {
  id: string;
  organization_id: string;
  sale_id: string;
  method: SalePaymentMethod;
  amount_kobo: number;
  reference: string | null;
  tendered_kobo: number | null;
  wallet_transaction_id: string | null;
  debt_record_id: string | null;
}

export interface DebtRecordsTable {
  id: string;
  organization_id: string;
  customer_id: string;
  sale_id: string;
  amount_kobo: number;
  paid_kobo: Generated<number>;
  /** Generated by the database from paid_kobo and voided_at. Never written. */
  status: ColumnType<'open' | 'settled' | 'voided', never, never>;
  voided_at: NullableTimestamp;
  /** 'YYYY-MM-DD', fixed when the credit was given. Null = no due date. */
  due_date: string | null;
  created_at: Generated<Date>;
}

export const REPAYMENT_METHODS = ['cash', 'transfer', 'card', 'wallet'] as const;
export type RepaymentMethod = (typeof REPAYMENT_METHODS)[number];

export interface DebtRepaymentsTable {
  id: string;
  organization_id: string;
  customer_id: string;
  amount_kobo: number;
  method: RepaymentMethod;
  reference: string | null;
  note: string | null;
  wallet_transaction_id: string | null;
  register_session_id: string | null;
  created_by: string;
  created_at: Generated<Date>;
}

export interface DebtRepaymentAllocationsTable {
  id: string;
  organization_id: string;
  repayment_id: string;
  debt_record_id: string;
  amount_kobo: number;
}

export const DELIVERY_STATUSES = ['queued', 'assigned', 'out_for_delivery', 'delivered', 'failed', 'cancelled'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type Fulfilment = 'delivery' | 'pickup';
export const COLLECTION_METHODS = ['cash', 'transfer', 'card'] as const;
export type CollectionMethod = (typeof COLLECTION_METHODS)[number];

export interface DeliveriesTable {
  id: string;
  organization_id: string;
  sale_id: string;
  location_id: string;
  customer_id: string | null;
  fulfilment: Fulfilment;
  address: string | null;
  /** 'YYYY-MM-DD' */
  scheduled_date: string;
  driver_id: string | null;
  expected_at: NullableTimestamp;
  status: Generated<DeliveryStatus>;
  confirmation_code: string;
  code_attempts: Generated<number>;
  cod_kobo: Generated<number>;
  collected_kobo: Generated<number>;
  attempts: Generated<number>;
  proof_method: 'code' | 'recipient_name' | null;
  received_by_name: string | null;
  delivered_at: NullableTimestamp;
  delivered_by: string | null;
  failure_reason: string | null;
  /** File-storage key of the signature captured at the door, if any. */
  signature_key: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DeliveryCollectionsTable {
  id: string;
  organization_id: string;
  delivery_id: string;
  method: CollectionMethod;
  amount_kobo: number;
  reference: string | null;
  collected_by: string;
  collected_at: Generated<Date>;
  remittance_id: string | null;
}

export interface DeliveryRemittancesTable {
  id: string;
  organization_id: string;
  driver_id: string;
  expected_kobo: number;
  counted_kobo: number;
  variance_kobo: number;
  register_session_id: string;
  received_by: string;
  note: string | null;
  created_at: Generated<Date>;
}

export interface DeliveryReturnsTable {
  id: string;
  organization_id: string;
  delivery_id: string;
  product_id: string;
  quantity: number;
  note: string | null;
  created_at: Generated<Date>;
}

export interface SyncOperationsTable {
  op_id: string;
  organization_id: string;
  device_id: string;
  actor_id: string;
  type: string;
  occurred_at: Timestamp;
  status: 'applied' | 'rejected';
  entity_id: string | null;
  flags: Generated<string[]>;
  error_code: string | null;
  error_message: string | null;
  payload: Jsonb;
  received_at: Generated<Date>;
  resolved_at: NullableTimestamp;
  resolved_by: string | null;
  resolution_note: string | null;
}

export type NotificationSeverity = 'info' | 'warning' | 'critical';

export interface NotificationsTable {
  id: string;
  organization_id: string;
  user_id: string;
  kind: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  data: Jsonb;
  source_key: string;
  read_at: NullableTimestamp;
  created_at: Generated<Date>;
}

export interface NotificationSettingsTable {
  organization_id: string;
  user_id: string;
  push_enabled: Generated<boolean>;
  sms_enabled: Generated<boolean>;
  daily_digest: Generated<boolean>;
  muted_kinds: Generated<string[]>;
  updated_at: Generated<Date>;
}

export interface PushDevicesTable {
  id: string;
  organization_id: string;
  user_id: string;
  token: string;
  platform: 'android' | 'ios' | 'web';
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  last_seen_at: TimestampWithDefault;
}

export interface NotificationDeliveriesTable {
  id: string;
  organization_id: string;
  notification_id: string;
  channel: 'push' | 'sms';
  target: string;
  status: Generated<'pending' | 'sent' | 'failed'>;
  attempts: Generated<number>;
  next_attempt_at: TimestampWithDefault;
  last_error: string | null;
  sent_at: NullableTimestamp;
  created_at: Generated<Date>;
}

export interface JobRunsTable {
  organization_id: string;
  job: string;
  period_key: string;
  started_at: Generated<Date>;
  finished_at: NullableTimestamp;
  error: string | null;
}

export interface DebtOverdueAlertsTable {
  organization_id: string;
  debt_record_id: string;
  bucket: 'days31to60' | 'days61to90' | 'days90plus' | 'past_due';
  created_at: Generated<Date>;
}

export type ExportStatus = 'queued' | 'running' | 'done' | 'failed' | 'expired';

export interface ExportsTable {
  id: string;
  organization_id: string;
  kind: 'audit_log';
  format: 'csv' | 'pdf';
  filters: Jsonb;
  status: Generated<ExportStatus>;
  row_count: number | null;
  file_key: string | null;
  file_size: number | null;
  error: string | null;
  attempts: Generated<number>;
  requested_by: string;
  created_at: Generated<Date>;
  started_at: NullableTimestamp;
  finished_at: NullableTimestamp;
  expires_at: NullableTimestamp;
}

export interface LocationHoursTable {
  organization_id: string;
  location_id: string;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
  /** 'HH:MM:SS' */
  opens_at: string;
  closes_at: string;
}

export interface BankAccountsTable {
  id: string;
  organization_id: string;
  bank_name: string;
  bank_code: string | null;
  account_name: string;
  account_number: string;
  all_branches: Generated<boolean>;
  is_default: Generated<boolean>;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface BankAccountBranchesTable {
  organization_id: string;
  bank_account_id: string;
  location_id: string;
}

export interface RolesTable {
  id: string;
  organization_id: string;
  name: string;
  kind: Role;
  permissions: Generated<string[]>;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface UserBranchesTable {
  organization_id: string;
  user_id: string;
  location_id: string;
}

export interface ApprovalsTable {
  id: string;
  organization_id: string;
  action: string;
  requested_by: string;
  approver_id: string;
  context: ColumnType<JsonValue, string | undefined, string>;
  created_at: Generated<Date>;
}

export interface CartEventsTable {
  id: string;
  organization_id: string;
  type: 'item_removed' | 'sale_cleared';
  actor_id: string;
  register_session_id: string | null;
  value_kobo: number;
  items: ColumnType<JsonValue, string | undefined, string>;
  approval_id: string | null;
  approval_required: boolean;
  approved: boolean;
  occurred_at: Timestamp;
  created_at: Generated<Date>;
}

export interface TaxesTable {
  id: string;
  organization_id: string;
  name: string;
  rate_type: 'percent' | 'fixed';
  rate_bps: number | null;
  amount_kobo: number | null;
  application: 'inclusive' | 'exclusive';
  scope: Generated<'all' | 'categories' | 'products'>;
  categories: Generated<string[]>;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface TaxProductsTable {
  organization_id: string;
  tax_id: string;
  product_id: string;
}

export interface SaleTaxesTable {
  id: string;
  organization_id: string;
  sale_id: string;
  tax_id: string;
  name: string;
  rate_type: 'percent' | 'fixed';
  rate_bps: number | null;
  amount_kobo: number | null;
  application: 'inclusive' | 'exclusive';
  taxable_kobo: number;
  tax_kobo: number;
}

export interface ProductUnitsTable {
  id: string;
  organization_id: string;
  product_id: string;
  name: string;
  factor: number;
  barcode: string | null;
  selling_price_kobo: number | null;
  wholesale_price_kobo: number | null;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface StockLotsTable {
  id: string;
  organization_id: string;
  product_id: string;
  location_id: string;
  batch_number: string | null;
  /** 'YYYY-MM-DD' */
  expiry_date: string | null;
  /** Minor units per base unit (numeric). */
  unit_cost: ColumnType<string, string | number, never>;
  received_quantity: number;
  source: LotSource;
  origin_lot_id: string | null;
  supplier_name: string | null;
  received_at: Generated<Date>;
  expiry_alerted_at: Date | null;
}

export interface StockLotLevelsTable {
  organization_id: string;
  lot_id: string;
  condition: StockCondition;
  quantity: number;
  updated_at: Generated<Date>;
}

export interface SuppliersTable {
  id: string;
  organization_id: string;
  name: string;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  bank_name: string | null;
  account_name: string | null;
  account_number: string | null;
  payment_terms_days: number | null;
  notes: string | null;
  is_active: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SupplierProductsTable {
  organization_id: string;
  supplier_id: string;
  product_id: string;
  supplier_code: string | null;
  last_unit_cost: ColumnType<string | null, string | number | null | undefined, string | number | null>;
  last_received_at: Date | null;
}

export type SupplierTransactionType = 'bill' | 'payment' | 'credit';
export const SUPPLIER_PAYMENT_METHODS = ['cash', 'transfer', 'card', 'cheque', 'other'] as const;
export type SupplierPaymentMethod = (typeof SUPPLIER_PAYMENT_METHODS)[number];

export interface SupplierTransactionsTable {
  id: string;
  organization_id: string;
  supplier_id: string;
  type: SupplierTransactionType;
  amount_kobo: number;
  due_date: string | null;
  method: SupplierPaymentMethod | null;
  reference: string | null;
  reference_type: string | null;
  reference_id: string | null;
  note: string | null;
  created_by: string | null;
  occurred_at: Generated<Date>;
  created_at: Generated<Date>;
}

export const PURCHASE_ORDER_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'sent', 'partially_received', 'received', 'closed_short', 'cancelled'] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

export interface PurchaseOrdersTable {
  id: string;
  organization_id: string;
  number: number;
  supplier_id: string;
  location_id: string;
  status: PurchaseOrderStatus;
  expected_date: string | null;
  note: string | null;
  created_by: string;
  submitted_at: Date | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  sent_at: Date | null;
  closed_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface PurchaseOrderLinesTable {
  id: string;
  organization_id: string;
  purchase_order_id: string;
  line_no: number;
  product_id: string;
  product_unit_id: string | null;
  unit_name: string;
  unit_factor: number;
  quantity: number;
  unit_price_kobo: number;
  received_quantity: Generated<number>;
}

export interface GoodsReceiptsTable {
  id: string;
  organization_id: string;
  number: number;
  location_id: string;
  supplier_id: string | null;
  supplier_name: string | null;
  purchase_order_id: string | null;
  invoice_number: string | null;
  invoice_total_kobo: number | null;
  opening: Generated<boolean>;
  status: 'pending_approval' | 'posted' | 'rejected';
  note: string | null;
  submitted_by: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  created_at: Generated<Date>;
}

export interface GoodsReceiptLinesTable {
  id: string;
  organization_id: string;
  goods_receipt_id: string;
  line_no: number;
  product_id: string;
  product_unit_id: string | null;
  unit_name: string;
  unit_factor: number;
  quantity: number;
  damaged_quantity: Generated<number>;
  unit_cost_kobo: number | null;
  batch_number: string | null;
  expiry_date: string | null;
  purchase_order_line_id: string | null;
}

export interface StockCountsTable {
  id: string;
  organization_id: string;
  number: number;
  location_id: string;
  scope: 'all' | 'categories' | 'products';
  categories: Generated<string[]>;
  blind: Generated<boolean>;
  status: 'counting' | 'pending_approval' | 'posted' | 'rejected' | 'cancelled';
  note: string | null;
  started_by: string;
  started_at: Generated<Date>;
  submitted_at: Date | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
}

export interface StockCountLinesTable {
  organization_id: string;
  stock_count_id: string;
  product_id: string;
  expected_at_start: number;
  counted: number | null;
  counted_by: string | null;
  counted_at: Date | null;
  reason: string | null;
}

export interface StockTransfersTable {
  id: string;
  organization_id: string;
  number: number;
  from_location_id: string;
  to_location_id: string;
  status: 'pending_approval' | 'in_transit' | 'received' | 'rejected' | 'cancelled';
  has_differences: Generated<boolean>;
  note: string | null;
  created_by: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  sent_at: Date | null;
  received_by: string | null;
  received_at: Date | null;
  created_at: Generated<Date>;
}

export interface StockTransferLinesTable {
  id: string;
  organization_id: string;
  stock_transfer_id: string;
  product_id: string;
  requested_lot_id: string | null;
  source_lot_id: string | null;
  batch_number: string | null;
  expiry_date: string | null;
  unit_cost: ColumnType<string | null, string | number | null | undefined, string | number | null>;
  quantity: number;
  quantity_received: number | null;
  difference_reason: string | null;
}

export type OrderStatusValue = 'quote' | 'confirmed' | 'in_production' | 'ready' | 'delivered' | 'cancelled';

export interface CustomOrdersTable {
  id: string;
  organization_id: string;
  number: number;
  customer_id: string;
  location_id: string;
  status: OrderStatusValue;
  title: string | null;
  note: string | null;
  due_date: string | null;
  valid_until: string | null;
  delivery_method: Generated<'pickup' | 'delivery'>;
  delivery_address: string | null;
  subtotal_kobo: number;
  discount_kobo: Generated<number>;
  tax_kobo: Generated<number>;
  tax_included_kobo: Generated<number>;
  total_kobo: number;
  deposit_required_kobo: Generated<number>;
  paid_kobo: Generated<number>;
  created_by: string;
  confirmed_at: Date | null;
  ready_at: Date | null;
  delivered_at: Date | null;
  delivered_by: string | null;
  delivery_note: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CustomOrderLinesTable {
  id: string;
  organization_id: string;
  order_id: string;
  line_no: number;
  product_id: string | null;
  description: string;
  quantity: number;
  unit_price_kobo: number;
  discount_kobo: Generated<number>;
  line_total_kobo: number;
  breakdown: ColumnType<JsonValue, string | undefined, string>;
  customisation: string | null;
}

export interface CustomOrderPaymentsTable {
  id: string;
  organization_id: string;
  order_id: string;
  type: 'payment' | 'refund';
  amount_kobo: number;
  method: 'cash' | 'transfer' | 'card' | 'mobile_money' | 'wallet';
  reference: string | null;
  note: string | null;
  created_by: string | null;
  occurred_at: Generated<Date>;
}

export interface CustomOrderStagesTable {
  id: string;
  organization_id: string;
  order_id: string;
  position: number;
  name: string;
  status: Generated<'pending' | 'in_progress' | 'done' | 'skipped'>;
  assigned_to: string | null;
  due_date: string | null;
  note: string | null;
  started_at: Date | null;
  completed_at: Date | null;
}

export interface CustomOrderFilesTable {
  id: string;
  organization_id: string;
  order_id: string;
  kind: 'artwork' | 'proof' | 'reference' | 'other';
  filename: string;
  storage_key: string;
  content_type: string;
  size_bytes: number;
  uploaded_by: string;
  approved_at: Date | null;
  approved_by: string | null;
  approval_note: string | null;
  created_at: Generated<Date>;
}

export interface CustomOrderMaterialsTable {
  id: string;
  organization_id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  cost_kobo: number;
  stock_batch_id: string;
  created_by: string;
  created_at: Generated<Date>;
}

export interface DB {
  organizations: OrganizationsTable;
  locations: LocationsTable;
  users: UsersTable;
  auth_sessions: AuthSessionsTable;
  outbox_events: OutboxEventsTable;
  audit_log: AuditLogTable;
  registers: RegistersTable;
  register_sessions: RegisterSessionsTable;
  register_cash_movements: RegisterCashMovementsTable;
  products: ProductsTable;
  stock_levels: StockLevelsTable;
  stock_movements: StockMovementsTable;
  customers: CustomersTable;
  customer_wallets: CustomerWalletsTable;
  wallet_transactions: WalletTransactionsTable;
  document_counters: DocumentCountersTable;
  sales: SalesTable;
  sale_items: SaleItemsTable;
  sale_payments: SalePaymentsTable;
  debt_records: DebtRecordsTable;
  debt_repayments: DebtRepaymentsTable;
  debt_repayment_allocations: DebtRepaymentAllocationsTable;
  deliveries: DeliveriesTable;
  delivery_collections: DeliveryCollectionsTable;
  delivery_remittances: DeliveryRemittancesTable;
  delivery_returns: DeliveryReturnsTable;
  sync_operations: SyncOperationsTable;
  notifications: NotificationsTable;
  notification_settings: NotificationSettingsTable;
  push_devices: PushDevicesTable;
  notification_deliveries: NotificationDeliveriesTable;
  job_runs: JobRunsTable;
  debt_overdue_alerts: DebtOverdueAlertsTable;
  exports: ExportsTable;
  location_hours: LocationHoursTable;
  bank_accounts: BankAccountsTable;
  bank_account_branches: BankAccountBranchesTable;
  roles: RolesTable;
  user_branches: UserBranchesTable;
  approvals: ApprovalsTable;
  cart_events: CartEventsTable;
  taxes: TaxesTable;
  tax_products: TaxProductsTable;
  sale_taxes: SaleTaxesTable;
  product_units: ProductUnitsTable;
  stock_lots: StockLotsTable;
  stock_lot_levels: StockLotLevelsTable;
  suppliers: SuppliersTable;
  supplier_products: SupplierProductsTable;
  supplier_transactions: SupplierTransactionsTable;
  purchase_orders: PurchaseOrdersTable;
  purchase_order_lines: PurchaseOrderLinesTable;
  goods_receipts: GoodsReceiptsTable;
  goods_receipt_lines: GoodsReceiptLinesTable;
  stock_counts: StockCountsTable;
  stock_count_lines: StockCountLinesTable;
  stock_transfers: StockTransfersTable;
  stock_transfer_lines: StockTransferLinesTable;
  custom_orders: CustomOrdersTable;
  custom_order_lines: CustomOrderLinesTable;
  custom_order_payments: CustomOrderPaymentsTable;
  custom_order_stages: CustomOrderStagesTable;
  custom_order_files: CustomOrderFilesTable;
  custom_order_materials: CustomOrderMaterialsTable;
}
