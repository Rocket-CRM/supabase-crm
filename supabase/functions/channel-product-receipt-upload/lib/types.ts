/** Reconstructed from live channel-product-receipt-upload callers.
 *  Supabase get_edge_function omitted this file from the deployed bundle listing.
 */

export type ImageInput = {
  url?: string;
  base64?: string;
};

export type UploadRequest = {
  image_urls?: string[];
  store_id?: string | null;
  user_tel?: string | null;
  user_full_name?: string | null;
  seller_code?: string | null;
  outcome_type?: string | null;
  outcome_mission_id?: string | null;
  earning_channel_id?: string | null;
  store_attribute_id?: string | null;
  mock_ocr?: MockOcrPayload | null;
  dry_run?: boolean;
};

export type MemberRef = {
  userId: string;
};

export type RoboflowLineProduct = {
  name: string;
  amount: number;
};

export type RoboflowResult = {
  is_clear: boolean;
  clarity_reason: string | null;
  sale_section_ocr: string;
  roboflow_amount: number | null;
  channel_class: string | null;
  channel_confidence: number | null;
  channel_id: string | null;
  channel_evidence: string | null;
  header_ocr: string | null;
  branch_name: string | null;
  receipt_datetime: string | null;
  line_products: RoboflowLineProduct[];
};

export type MockOcrPayload = {
  is_clear?: boolean;
  clarity_reason?: string | null;
  sale_section_ocr?: string;
  grand_total?: number | null;
  channel_class?: string | null;
  branch_name?: string | null;
  receipt_number?: string | null;
  line_products?: RoboflowLineProduct[];
  _confidence?: Record<string, number>;
};

export type RetrieveLine = {
  line_name: string;
  exact_match?: { id?: string | null } | null;
  candidates?: Array<{ id: string; name: string; similarity?: number | null }>;
};

export type EvaluateResult = {
  route?: string;
  reasons?: unknown[];
  ocr_suggestions?: Record<string, unknown> | null;
  eligible_amount?: number | null;
};

export type ProcessResult = {
  index: number;
  status: string;
  points?: number;
  eligible_amount?: number;
  reasons?: string[];
  receipt_upload_id?: string | null;
  purchase_ledger_id?: string | null;
  error?: string;
  details?: string | null;
  dry_run?: boolean;
  route?: string | null;
  receipt_number?: string | null;
  store_attribute_id?: string | null;
  ocr_suggestions?: Record<string, unknown> | null;
  roboflow_source?: string | null;
  image_url?: string | null;
};
