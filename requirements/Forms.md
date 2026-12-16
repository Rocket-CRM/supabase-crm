# Forms & User Profile

Merchant-configurable member data: standard profile columns, optional custom questions, standalone surveys, and conditional visibility. Default values live on the member row; custom answers live on form submissions linked to that member.

Owner surfaces: loyalty-admin, loyalty-user

## Concept

Forms decide what the brand learns about a member. The signup/profile form collects it once at Join (and on later edit); surveys collect it again at any point, usually in exchange for a reward. Both feed the member profile that segmentation, reporting, and automation read. Member data comes from **two cooperating field systems** that share one member-facing template for signup and profile edit.

**Default fields** — Built-in profile keys (name, email, address, birth date, gender, ID card/passport, and similar). Merchants switch each on or off and set four independent flags: **required**, **visible to member** (shown on signup/edit), **visible to admin** (shown in Customer 360), and **editable by member** (off = write-once). The flags are independent because not all data comes from the member: a field hidden from members is staff-entered (a hotel noting pillow preference or guest temperament), and a field hidden from admins is stored but kept out of the member view (confidential). Values live on the member record, not in form responses.

**Custom fields** — Merchant-defined questions a standard key can't cover (e.g. "How would you describe your skin?"): free text, single-select, or multi-select, each with a label, storage key, placeholder, required flag, and options. Every custom field belongs to a **group**. Groups exist for admins and reporting (answers roll up by group); members see a flat list on a separate step from default fields, so signup never shows one overwhelming page. Labels and options are translated centrally.

**USER_PROFILE template** — One special template per merchant (`code = 'USER_PROFILE'`) that holds custom profile questions. Must be **published** to appear in the member profile/signup template. Custom answers for a member are read and written through that template’s submission row.

**Survey** — A standalone questionnaire the brand publishes to gather opinion or data after signup: satisfaction, product follow-up (e.g. skin condition after using a product), event feedback. The brand gets data and a report; the member can earn a reward for completing it. A survey has four parts: **details** (name, code, banner), **fields** (text, email, phone, number, date, currency, single/multi-select), **submission limits** (per member or in total, per period — usually once per member so the reward can't be farmed), and **completion reward** (points or a ticket). Members reach it through a link the brand places in the member app or messages. Submissions are also usable in automation — as a trigger or condition to message, tag, or assign the member.

**Form submission** — A single fill event for a template: links merchant, optional member, source metadata, and status (**draft** or **completed**). Profile custom fields use one logical submission per member per USER_PROFILE form; surveys create a new submission each time (subject to limits).

**Form response** — One answered field on a submission: text, multi-select array, or structured object value.

**Conditions** — Rules that show, hide, enable, disable, or require a target field when a source field matches an operator. Apply to custom fields on a template (including USER_PROFILE).

**Persona scoping** — Default and custom fields may list `persona_ids`; empty means all personas. The profile template RPC filters fields for the authenticated member’s persona.

**Profile completion flag** — `user_accounts.is_signup_form_complete` records that the member completed signup profile at least once; merchants can add new required fields later and still force another pass (see Signup & Login).

**Signup vs edit** — The same template builder powers signup (`p_mode = 'new'`) and profile edit (`p_mode = 'edit'`): structure from cache/config, values loaded live for edit.

Survey rewards run as a hidden automation attached to the survey; submission caps use the shared participation-limit model. The profile form is never capped.

## Rules

### Default fields

- Each merchant has rows in **`user_field_config`** per `field_key`. Inactive keys (`active_status = false`) are omitted from member templates; auth-managed keys (e.g. phone, LINE id) stay off the free-text profile form.
- Required default fields must be non-empty on save; format validation runs when `validate_format` is true (pattern / length from config).
- **Phone** is stored as `user_accounts.tel`; **email**, names, **birth_date**, **id_card**, **line_id**, **gender**, and related keys map to `user_accounts` columns. Address keys map to **`user_address`** (upserted with the member).
- Persona filter: if `persona_ids` is set, the field appears only when the member’s persona is in the list.
- Admin may edit fields marked `editable_by_admin`; member edit respects `editable_by_user` and visibility flags.

### Custom fields (USER_PROFILE)

- At most one USER_PROFILE template per merchant (by product convention); it must be **published** for custom sections to render.
- Custom values are stored only in **`form_responses`** tied to a **`form_submissions`** row for that template and `user_id`. Saving profile upserts account/address columns and merges custom responses into the member’s USER_PROFILE submission.
- Soft-deleted field definitions (`form_fields.deleted_at`) must not accept new answers; historical responses may remain for audit.

### Surveys

- Member-facing survey APIs expose only templates with **`status = 'published'`** and **`form_category = 'survey'`**.
- Submission uses **`bff_user_submit_survey`** / **`submit_form_public`** (anonymous or identified via `ref_userid` / `tel` when no JWT).
- Per-user and campaign-wide caps use **`transaction_limits`** with `entity_type = 'form'`, enforced on public submit. **USER_PROFILE** saves and anonymous survey paths configured to skip limits are not capped the same way.
- Optional **`banner_url`** on the template: shown at the top of the member survey; blank hides the banner.
- Survey rewards are configured via hidden workflow config (`system_survey_reward:{form_id}`); display copy comes from that config, not the form name alone. `bff_upsert_form_reward_workflow` sets `allow_re_enrollment = (frequency = 'every')` so repeat-submission rewards run on subsequent completions while `'once'` rewards enroll once per member.
- Completed non-`USER_PROFILE` submissions from `submit_form_public` emit `crm.events.form` via `chokepoint_post_form_event`, routed by `inngest-event-router-serve` (`amp-form-router` → `amp-dispatch-realtime-event`, carrying `submission_id` as `record_id` plus `answers` and timezone-formatted `answers_display`; and `mission-form-router` → `mission/evaluate` for `form_submission` missions).

### Conditions and validation

- Operators include equals, not equals, contains, is empty / not empty, greater than, less than (per enum on `form_conditions`).
- Actions: show, hide, enable, disable, require on **`target_field_key`** when **`source_field_key`** matches **`compare_value`** (where applicable).
- Field-level: `is_required`, regex, min/max numeric, min/max selections on multi-select.
- Group-level: **`require_at_least_one`** on a field group forces at least one field in the group to be filled.
- Server validation: **`validate_form_submission`** before persist; profile save runs the full profile validator inside **`bff_save_user_profile`**.

### Consent and channels (profile template)

- Profile template payload may include PDPA sections and communication channel/topic blocks. Acceptance writes **`user_consent_ledger`** and updates **`user_accounts.channel_*`** plus **`user_communication_preferences`** on save (see Consent domain).
- PDPA interaction types drive UI: notice (read-only), text content (checkbox), checkbox options (multi-option blocks including channels).

### Cache

- Merged profile **structure** (default config, custom config, persona metadata, consent shells) is cached in Redis (~5 minutes, key pattern `merchant:{merchant_id}:user_profile_template:all_languages`). **Values are always read from the database** on edit/submit.
- Cache invalidates on merchant profile/form config changes (DB triggers on `user_field_config`, form template children, and related invalidation helpers).

### Status and sources

- Template **`status`**: `draft` → `published` → `archived`. Only published templates are active for members (USER_PROFILE and surveys).
- Submission **`status`**: `draft` (e.g. bulk import placeholder) or `completed`.
- **`source`** / **`source_id`** / **`source_id_2`** identify origin (member app, event, bulk import, survey web). Unique dedup index on `(source_id, source_id_2)` when both set.
- The AMP **Submit Form** node writes a form answer on the member's behalf (`fn_amp_submit_form`, `source = 'amp'`, `source_id` = workflow). Reacting to survey answers is done with workflow entry conditions or condition splits on form answers, not on the form itself (`AMP_Workflows.md`).

## Journeys

### Admin journey

| Page | Owning repo | BFF / RPC |
| --- | --- | --- |
| User profile form settings | loyalty-admin | `bff_admin_get_user_profile_config`, `bff_admin_upsert_user_profile_config` |
| External code pools (profile field) | loyalty-admin | `user_field_config` + upsert config; code tables per field |
| Surveys list | loyalty-admin | list via survey actions / `bff_get_form_details` |
| Survey create/edit | loyalty-admin | `bff_upsert_form`, `bff_get_form_details`, `bff_get_form_reward_workflow_config`, `bff_upsert_form_reward_workflow` |
| Survey reports (Reports → Surveys) | loyalty-admin | `bff_report_surveys` — see `Analytics.md` |
| Customer 360 — profile tab / edit | loyalty-admin | `bff_get_user_profile_template` (admin audience), direct `user_accounts` / field config reads |
| Event registration (survey link) | loyalty-admin | `bff_get_form_details_user` |
| Front line / order booking — create member | loyalty-admin | `bff_get_user_profile_template`, validation helpers (not always `bff_save_user_profile` — may use admin member APIs) |

| Setting | Effect on behaviour |
| --- | --- |
| Default field active | Off → field absent everywhere (member and admin) |
| Default field required | Member can't pass the default-fields step (or save edit) while empty |
| Default field visible to member | Off → not on signup/edit; admin-entered only (Customer 360) |
| Default field visible to admin | Off → stored but hidden from admin profile views |
| Default field editable by member | Off → write-once: member fills it at signup, then it is locked on profile edit once it has a value |
| Default field persona scope | Field appears only for listed personas; empty = everyone |
| Custom group | Admin/report grouping only; members see a flat list |
| Custom field type, key, label, placeholder, required, options | Question shape on the custom-fields step; options required for single/multi-select |
| Field conditions | `form_conditions` on USER_PROFILE or survey template |
| Survey name, code, banner, status | Publish gates member visibility; banner shown atop the survey, blank hides it |
| Survey submission limits | Per member or total, count per period (e.g. once per member all-time); exceeding shows a limit error |
| Survey completion reward | Points or a ticket type granted on submit; shown to the member as a reward badge before and a result after |
| Allow bulk import (non–USER_PROFILE) | `form_templates.allow_bulk_import` |

1. **User profile form settings** — Three sections: **Default fields** (activate the keys you need, set the four flags and persona scope), **Validated codes** (gated-signup code fields and their pools), **Custom fields** (create a group first, then its questions). Save merges config without wiping nested id-card / code-pool settings.
2. **Forms and Survey → Survey** — Create survey: details, fields (with conditions), submission limits, completion reward; publish; copy the member link and place it in the member app (icon/banner) or a message.
3. **Reports → Surveys** — Review aggregated responses for a published survey.
4. **Customer 360** — View or edit member profile; custom values read from USER_PROFILE submission responses.

### Member journey

| Step | Owning repo | BFF / RPC |
| --- | --- | --- |
| Signup profile (after auth) | loyalty-user | `bff_get_user_profile_template`, `bff_save_user_profile` |
| Edit profile | loyalty-user | `bff_get_user_profile_template` (`p_mode = 'edit'`), `bff_save_user_profile` |
| Survey list | loyalty-user | survey list API (published surveys only) |
| Survey detail / submit | loyalty-user | `bff_user_get_survey_details`, `bff_user_submit_survey` |

1. **Signup** — After auth, the member walks persona → default fields → custom fields (own step, no group headings) → consent (sequence and states in `Signup_Login.md`); submit saves everything and marks the profile complete.
2. **Edit profile** — Profile → Edit profile shows member-visible fields prefilled; write-once fields that already have a value are locked; save merges account, address, custom answers, consent, and channels.
3. **Survey** — Open the survey link: banner, questions, and reward badge (if any) → submit → success with reward result, or field errors / limit reached.

Errors the member may see: required field, format validation, consent not accepted, survey limit exceeded, or unpublished/missing survey identifier.

## System

### Data model

| Object | Role |
| --- | --- |
| `user_field_config` | Per-merchant default field metadata: key, label, type, validation, order, visibility, persona_ids, `config` jsonb (external codes, id document settings). |
| `user_accounts` | Default field values; `persona_id`, `is_signup_form_complete`, `channel_*`, identity columns. |
| `user_address` | Address-line default fields (1:1 with member). |
| `form_templates` | Form definition: `code` (USER_PROFILE or null), `form_category` (`survey` or null), `status`, `banner_url`, `allow_bulk_import`, merchant scope. |
| `form_field_groups` | Section headers; `require_at_least_one`. |
| `form_fields` | Custom field defs: `field_key`, `field_type`, `text_format`, validation, persona_ids, admin visibility flags, soft delete. |
| `form_field_options` | Select options. |
| `form_conditions` | Conditional UI/validation rules. |
| `form_submissions` | Submission header: `form_id`, `merchant_id`, `user_id` (nullable for anonymous), `status`, `source`, `ref_userid`, `tel`, dedup ids, `skip_cdc`. |
| `form_responses` | Answers: `submission_id`, `field_id`, `text_value`, `array_value`, `object_value`. |
| `transaction_limits` | Survey caps (`entity_type = 'form'`). |
| `user_consent_ledger` | PDPA acceptances on profile save (Consent domain). |

**Profile linkage:** `user_id` on `form_submissions` ties USER_PROFILE responses to `user_accounts.id`. Signup completion flag is on the account row, not on the submission status alone. Bulk import may insert a **draft** USER_PROFILE submission to establish the relationship before responses exist.

### Functions

| Function | Role |
| --- | --- |
| `fn_seed_default_user_field_config` / `trigger_seed_default_user_field_config` | Seed default keys for new merchants. |
| `get_default_user_fields` | Resolve default field definitions by visibility context. |
| `bff_admin_get_user_profile_config` / `bff_admin_upsert_user_profile_config` | Admin read/write of default + USER_PROFILE structure. |
| `bff_get_user_profile_template` | Member/admin template: structure (+ values in edit), persona, PDPA, channels; Redis-backed structure. |
| `bff_save_user_profile` | Atomic profile save: accounts, address, USER_PROFILE responses, consent, channels; sets signup complete. |
| `mark_signup_form_complete` | Explicit completion marker when needed outside save. |
| `bff_get_form_details` / `bff_upsert_form` | Admin survey (and form) edit pipeline. |
| `bff_get_form_details_user` / `bff_user_get_survey_details` | Member-facing published form/survey definition. |
| `submit_form_public` / `submit_form_response` / `bff_user_submit_survey` / `chokepoint_post_form_event` | Persist survey (and generic) submissions; `submit_form_public` emits `crm.events.form` for non-`USER_PROFILE` completions. |
| `validate_form_submission` | Server-side validation gate. |
| `fn_check_form_submission_limits` | Limit enforcement for surveys. |
| `fn_get_user_form_values` | Read custom answers by field keys for segmentation/AMP. |
| `evaluate_field_visibility` / `get_field_dependencies` | Condition evaluation helpers. |
| `fn_amp_submit_form` | AMP/event path for structured form posts. |
| `bff_report_surveys` | Admin survey report (answer share per option); owned by `Analytics.md`. `get_form_submission_summary` / `get_form_dashboard_aggregated` still exist but loyalty-admin no longer calls them. |
| `bff_get_form_reward_workflow_config` / `bff_upsert_form_reward_workflow` | Survey reward wiring. |

### Flows

**Profile load:** Client calls `bff_get_user_profile_template` → load cached structure → merge live `user_accounts` / `user_address` / USER_PROFILE `form_responses` / consent state → apply persona and condition metadata.

**Profile save:** Client posts full template payload to `bff_save_user_profile` → validate → upsert account + address → upsert USER_PROFILE submission + responses → write consent ledger and channel prefs → set `is_signup_form_complete`.

**Survey admin save:** loyalty-admin sends a flat field list; `bff_upsert_form` auto-creates `default_fields` when no groups are sent, and on later saves assigns fields missing `group_id` to `default_fields` (or the first kept group). Member load (`bff_get_form_details_user`) only returns fields joined to a group.

**Survey submit:** Load published survey → client validation → `fn_check_form_submission_limits` (if applicable) → insert submission + responses → trigger reward workflow if configured.

**Import:** Customer import may create draft USER_PROFILE submission (`source = 'bulk_import'`) when a published USER_PROFILE exists and the member has no submission yet.

### External services

- **Redis** — Profile template structure cache (`extensions.user_profile_cache_*` helpers).
- **AMP / workflows** — Survey rewards and analysis (`fn_amp_analysis_query_form_summary`, user profile form id helper for AMP).

### Known gaps

- No database unique constraint on `(merchant_id, form_id, user_id)` for USER_PROFILE; one submission per member is enforced by application upsert logic — duplicate rows would be a data bug.
- Legacy **`submission_number`** uniqueness per merchant is for older numbering, not member identity.
- Merchant-specific survey UIs (e.g. rice survey in loyalty-admin) bypass generic survey list for dedicated flows; behaviour is duplicated at the app layer.
- Registry may list overloaded symbols (e.g. two `submit_form_response` arities); clients use the RPC signature their app generated.

## Related

- **Signup & Login** — Auth `next_step`, `form_step`, profile completion flag, and signup code validation on save.
- **Consent** — PDPA templates, ledger writes, and version rules bundled in profile template.
- **Customer Import System** — Optional draft USER_PROFILE submission on import.
- **Tag and Persona** — Persona selection and `persona_ids` field scoping.
- **AMP (workflows)** — Survey rewards, form analysis, `fn_amp_submit_form`.
- **Syngenta Events** — Event-linked surveys and registration forms.
