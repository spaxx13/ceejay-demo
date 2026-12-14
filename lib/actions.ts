"use server";

import { randomInt } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { waitUntil } from "@vercel/functions";
import bcrypt from "bcryptjs";
import {
  OTP_GATE_ENABLED,
  MAX_PRICE_EDITS,
  SITE_URL,
  BOOKING_CONFIRMATION_WINDOW_MINUTES,
  ICLOUD_CHECK_PRICE_PESOS,
  PICKUP_DELIVERY_PUBLIC_ENABLED,
  PICKUP_DELIVERY_MOBILE_ENABLED,
  PICKUP_DELIVERY_SKIP_OTP,
} from "@/lib/config";
import { CHECKLIST_TEMPLATE } from "./checklist";
import { sendPushToTokens } from "./pushNotifications";
import {
  query,
  queryOne,
  getCustomerPushTokens,
  deleteCustomerPushToken,
  saveStaffPushToken,
  getUserAuthByEmail,
  getUsers,
  getTechnicians,
  getBranches,
  getCourierRequestById,
  getCourierRequestByReference,
  pickPickupDeliveryBranchByShare,
  getRiders,
  getLookups,
  getCustomers,
  getDeviceModels,
  getServicePrices,
  getRequests,
  getRequestById,
  getRequestsByConfirmationToken,
  getRequestsByBookingGroup,
  isFirstHomeServiceBookingInGroup,
  getRepairRecordById,
  getServiceAgreements,
  getServiceAgreementsForRequest,
  getServiceAgreementsForRepairRecord,
  getRepairRecordStatus,
  getCustomFormFields,
  getCrmBroadcastRecipients,
  createCrmBroadcast,
  cancelCrmBroadcast,
  logActivity,
  notifyAdmins,
  notifyAdminsAboutWalkIn,
  notifyTechnician,
  notifyRider,
  canManageHomeServiceRequests,
  canDeleteHomeServiceRequests,
  canAccessCrm,
  canManageWalkIns,
  canManagePickupDelivery,
  canManageCourierRequest,
  canWaiveServiceFee,
  canManageRepairPricing,
  canEditRepairPrice,
  canManageManualChecklists,
  getManualRepairRecordById,
  getManualChecklists,
  getManualChecklistsForRecord,
  isBranchHidden,
  isPickupDeliveryJobHidden,
  getIcloudCheckById,
  createIcloudCheck,
  markIcloudCheckPaymentPending,
  markIcloudCheckChecked,
  markIcloudCheckFailed,
  markIcloudCheckRefundNeeded,
  markHomeServiceDownpaymentPending,
  markRepairRecordQrPaymentPending,
  getTodayCheckIn,
  getStaffChatMessages,
  notifyStaffChatMessage,
  pickupDeliveryStage,
  getNotifications,
  isNotificationVisible,
  type PickupDeliveryStage,
} from "./db";
import { getCurrentUser, setSession, clearSession, requireRole } from "./auth";
import {
  sendRepairReceiptEmail,
  sendCancellationEmail,
  sendQuotationEmail,
  sendPickupDeliveryBookingConfirmedEmail,
  sendLeadReplyEmail,
  sendBroadcastEmail,
  sendWalkInOtpEmail,
  sendPublicQuoteEmail,
  sendTrackingLinkEmail,
  sendTechnicianOnTheWayEmail,
  sendCourierBookingEmail,
  sendCourierShippedEmail,
  emailConfigured,
  getEmailAccountStatus,
  type EmailAccountStatus,
} from "./email";
import { isOnTheWayStatus, distanceKm } from "./technicianTracking";
import { COURIER_AGREEMENT_VERSION, COURIER_LIST, COURIER_SELF_SHIP_NOTICE, COURIER_TRACKING_REMINDER, COURIER_PACKING_TIPS, isCourierReceivingBranch, COURIER_PAYMENT_METHODS, courierStatusLabel, SELF_BOOK_COURIER_LIST, SELF_BOOK_NOTICE, SELF_BOOK_TRACKING_REMINDER, SELF_BOOK_PACKING_TIPS } from "./courierService";
import type { CourierStatus, StaffChatMessage } from "./types";
import { storageConfigured, createSignedUploadUrl, deleteStorageObject, UPDATES_BUCKET } from "./storage";
import { PICKUP_DELIVERY_AGREEMENT_VERSION } from "./pickupDeliveryAgreement";
import { getRequestUpdateById } from "./db";
import { sendSms, sendOtpSms, smsConfigured, normalizePhone, isValidPhone, getAccountStatus, type SmsAccountStatus } from "./sms";
import {
  SUNDAY_ONLY_PROVINCES,
  DOWNPAYMENT_PROVINCES,
  serviceFeeAmount,
  requestServiceFee,
  pickupDeliveryQuote,
  PICKUP_DELIVERY_FEE_MIN_PESOS,
  pickupDeliveryCovers,
  pointInPickupDeliveryCoverage,
  EXCLUDED_FROM_PICKUP_DELIVERY,
  PICKUP_DELIVERY_COVERAGE_LABEL,
  pickupDeliveryMinDateStr,
  EXCLUDED_FROM_HOME_SERVICE,
} from "./homeServiceFees";
import { getRepairQuote } from "./servicePricing";
import { formatDate, isCheckInOpen, todayDateStr, toManilaDateStr } from "./format";
import { createCheckoutSession as createPaymongoCheckoutSession, paymongoConfigured } from "./paymongo";
import { confirmBookingRows, type ConfirmBookingResult } from "./paymentProcessing";
import { checkIcloudStatus } from "./sickw";
import {
  PICKUP_CONDITION_TEMPLATE,
  PICKUP_CONDITION_RESULTS,
  type PickupConditionResult,
  REQUEST_EXCEPTION_KINDS,
  REQUEST_EXCEPTION_LABELS,
  type Role,
  type LookupKind,
  type CustomFieldType,
  type ChecklistItem,
  type ChecklistResult,
  type ChecklistPhase,
  type Expense,
  type HomeServiceRequest,
  type DeviceConditionChecklist,
  type PickupPhoto,
  type RequestUpdateMedia,
  type RequestExceptionKind,
  type User,
  type ManualRepairRecord,
} from "./types";

// Sends an FCM push to every device the customer has registered, pruning
// whatever comes back as no-longer-registered (app uninstalled, etc.). `url`
// is an in-app path (e.g. "/track-technician/<token>") — PushNotificationRegistrar.tsx
// listens for the tap and navigates there.
async function sendCustomerPush(customerId: string, title: string, body: string, url?: string) {
  const tokens = await getCustomerPushTokens(customerId);
  const { expiredTokens } = await sendPushToTokens(tokens, title, body, url);
  await Promise.all(expiredTokens.map((token) => deleteCustomerPushToken(token)));
}

function str(fd: FormData, key: string) {
  return String(fd.get(key) ?? "").trim();
}
function listStr(fd: FormData, key: string) {
  return fd.getAll(key).map(String).filter(Boolean);
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- Auth ----------

export async function loginAction(_prev: { error?: string } | undefined, formData: FormData) {
  const email = str(formData, "email").toLowerCase();
  const password = str(formData, "password");
  const user = await getUserAuthByEmail(email);
  if (!user || !user.active || !(await bcrypt.compare(password, user.passwordHash))) {
    return { error: "Invalid email or password." };
  }
  await setSession(user.id, formData.get("remember") === "on");
  await query("insert into login_logs (user_id, user_name, user_email, role) values ($1,$2,$3,$4)", [user.id, user.name, user.email, user.role]);
  redirect(user.role === "technician" ? "/technician" : user.role === "rider" ? "/rider" : "/admin");
}

export async function logoutAction() {
  await clearSession();
  redirect("/login");
}

export type CheckInResult = { ok: true } | { ok: false; error: string };

// Marks a technician or branch admin as checked in at a branch for today —
// distinct from login_logs (see 0060_check_ins.sql). A live selfie is
// required (see SelfieCapture, which never offers picking an existing
// photo — only the device's own camera) to confirm the person physically
// there is who they say they are. The other failure cases stay silent
// no-ops rather than surfacing an error: the form only ever offers
// branches the account is actually allowed to check into, so a mismatch
// there means a stale page (already checked in elsewhere, or a branch the
// account lost access to since the page loaded) rather than a real error
// worth showing.
export async function checkIn(_prev: CheckInResult | undefined, formData: FormData): Promise<CheckInResult> {
  const user = await getCurrentUser();
  if (!user || (user.role !== "technician" && user.role !== "branch_admin")) return { ok: false, error: "Not signed in." };
  if (!isCheckInOpen()) return { ok: false, error: "Check-in opens at 6:00 AM." };

  const photoDataUrl = str(formData, "photoDataUrl");
  if (!photoDataUrl.startsWith("data:image/")) return { ok: false, error: "Take a selfie to check in." };

  const branchId = str(formData, "branchId");
  const branches = await getBranches();
  const branch = branches.find((b) => b.id === branchId && b.active);
  if (!branch) return { ok: false, error: "Select a branch to check in at." };

  const allowed =
    user.role === "technician"
      ? (await getTechnicians()).find((t) => t.id === user.technicianId)?.branchIds.includes(branchId)
      : user.assignedBranchIds.length === 0 || user.assignedBranchIds.includes(branchId);
  if (!allowed) return { ok: false, error: "You're not assigned to that branch." };

  if (await getTodayCheckIn(user.id)) return { ok: true }; // already checked in today — treat as success, not an error

  await query("insert into check_ins (user_id, user_name, role, branch_id, branch_name, photo_data_url) values ($1,$2,$3,$4,$5,$6)", [
    user.id,
    user.name,
    user.role,
    branch.id,
    branch.name,
    photoDataUrl,
  ]);
  revalidatePath(user.role === "technician" ? "/technician" : "/admin");
  return { ok: true };
}

// ---------- Staff Chat ----------
// Group chat rooms signed-in staff accounts can post to and read — not a
// customer feature. "all" (/staff-chat) is every role (owner admin, branch
// admin, technician, rider); "admin" (/admin/admin-chat) is owner admin +
// branch admin only, enforced here server-side (never trust the room the
// client claims to be posting/polling from). The client (StaffChatView)
// polls pollStaffChatMessages on an interval, the same way live technician
// tracking already polls for position updates — no websocket/Realtime
// infra in this app.

function canUseStaffChatRoom(user: User, room: StaffChatMessage["room"]) {
  return room === "all" || user.role === "owner_admin" || user.role === "branch_admin";
}

export async function pollStaffChatMessages(afterId: string | null, room: StaffChatMessage["room"] = "all"): Promise<StaffChatMessage[]> {
  const user = await getCurrentUser();
  if (!user || !canUseStaffChatRoom(user, room)) return [];
  return getStaffChatMessages(room, afterId ?? undefined);
}

export type PostStaffChatMessageResult = { ok: true } | { ok: false; error: string };

export async function postStaffChatMessage(_prev: PostStaffChatMessageResult | undefined, formData: FormData): Promise<PostStaffChatMessageResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "You must be signed in." };

  const room: StaffChatMessage["room"] = str(formData, "room") === "admin" ? "admin" : "all";
  if (!canUseStaffChatRoom(user, room)) return { ok: false, error: "You don't have access to this chat." };

  const body = str(formData, "body").trim();
  if (!body) return { ok: false, error: "Type a message first." };
  if (body.length > 2000) return { ok: false, error: "Message is too long (max 2000 characters)." };

  await query("insert into staff_chat_messages (user_id, user_name, role, room, body) values ($1,$2,$3,$4,$5)", [
    user.id,
    user.name,
    user.role,
    room,
    body,
  ]);
  revalidatePath(room === "admin" ? "/admin/admin-chat" : "/staff-chat");
  await notifyStaffChatMessage(user.id, user.name, room, body);
  return { ok: true };
}

// ---------- Staff Accounts ----------

export async function createUser(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const name = str(formData, "name");
  const email = str(formData, "email").toLowerCase();
  const password = str(formData, "password");
  const role = str(formData, "role") as Role;
  let technicianId = str(formData, "technicianId") || null;
  const riderId = role === "rider" ? str(formData, "riderId") || null : null;
  const assignedBranchIds = role === "branch_admin" ? formData.getAll("assignedBranchIds").map(String) : [];
  const canManageRequests = role === "branch_admin" ? formData.get("canManageRequests") === "on" : true;
  const canDeleteRequests = role === "branch_admin" ? formData.get("canDeleteRequests") === "on" : true;
  const canViewAllBranches = role === "branch_admin" ? formData.get("canViewAllBranches") === "on" : true;
  const canViewSalesFlag = role === "branch_admin" ? formData.get("canViewSales") === "on" : true;
  const canAccessCrmFlag = role === "branch_admin" ? formData.get("canAccessCrm") === "on" : true;
  const canManageWalkInsFlag = role === "branch_admin" ? formData.get("canManageWalkIns") === "on" : true;
  const canManagePickupDeliveryFlag = role === "branch_admin" ? formData.get("canManagePickupDelivery") === "on" : true;
  const canManageCourierFlag = role === "branch_admin" ? formData.get("canManageCourier") === "on" : true;
  const canWaiveServiceFeeFlag = role === "branch_admin" ? formData.get("canWaiveServiceFee") === "on" : true;
  const canManageRepairPricingFlag = role === "branch_admin" ? formData.get("canManageRepairPricing") === "on" : true;
  const canEditRepairPriceFlag = role === "branch_admin" ? formData.get("canEditRepairPrice") === "on" : true;
  const canManageManualChecklistsFlag = role === "technician" ? formData.get("canManageManualChecklists") === "on" : true;
  const phone = str(formData, "phone");
  if (!name || !email || !password || !role) return;
  if (role === "rider" && !riderId) return; // must link to an existing Rider record (Settings > Riders)

  const existing = await getUserAuthByEmail(email);
  if (existing) return;

  // No existing Technician record picked — create one now with the chosen
  // branch(es) and link it, instead of requiring a separate trip to
  // Settings > Technicians before this account can be created.
  if (role === "technician" && !technicianId) {
    const technicianBranchIds = listStr(formData, "technicianBranchIds");
    if (technicianBranchIds.length > 0) {
      const created = await queryOne<{ id: string }>(
        "insert into technicians (name, contact_number, email, employment_status, branch_ids) values ($1,'',$2,'full_time',$3) returning id",
        [name, email, technicianBranchIds]
      );
      technicianId = created!.id;
    }
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const created = await queryOne<{ id: string }>(
    "insert into users (name, email, password_hash, role, technician_id, rider_id, assigned_branch_ids, can_manage_requests, can_delete_requests, can_view_all_branches, can_access_crm, can_manage_walkins, can_waive_service_fee, can_manage_repair_pricing, can_edit_repair_price, can_manage_manual_checklists, phone, can_manage_pickup_delivery, can_view_sales, can_manage_courier) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning id",
    [
      name,
      email,
      passwordHash,
      role,
      role === "technician" ? technicianId : null,
      riderId,
      assignedBranchIds,
      canManageRequests,
      canDeleteRequests,
      canViewAllBranches,
      canAccessCrmFlag,
      canManageWalkInsFlag,
      canWaiveServiceFeeFlag,
      canManageRepairPricingFlag,
      canEditRepairPriceFlag,
      canManageManualChecklistsFlag,
      phone,
      canManagePickupDeliveryFlag,
      canViewSalesFlag,
      canManageCourierFlag,
    ]
  );
  await logActivity("user", created!.id, `${actor.name} created staff account "${name}" (${email}, ${role})`, actor.name);
  revalidatePath("/admin/users");
  revalidatePath("/admin/technicians");
  revalidatePath("/admin/riders");
}

export async function updateUser(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const userId = str(formData, "id");
  const users = await getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return;

  const email = str(formData, "email").toLowerCase();
  if (email) {
    const existing = await getUserAuthByEmail(email);
    if (existing && existing.id !== userId) return;
  }

  const name = str(formData, "name") || user.name;
  const role = (str(formData, "role") || user.role) as Role;
  let technicianId = str(formData, "technicianId") || null;
  const riderId = role === "rider" ? str(formData, "riderId") || user.riderId : null;
  const password = str(formData, "password");
  const assignedBranchIds = role === "branch_admin" ? formData.getAll("assignedBranchIds").map(String) : [];
  const canManageRequests = role === "branch_admin" ? formData.get("canManageRequests") === "on" : true;
  const canDeleteRequests = role === "branch_admin" ? formData.get("canDeleteRequests") === "on" : true;
  const canViewAllBranches = role === "branch_admin" ? formData.get("canViewAllBranches") === "on" : true;
  const canViewSalesFlag = role === "branch_admin" ? formData.get("canViewSales") === "on" : true;
  const canAccessCrmFlag = role === "branch_admin" ? formData.get("canAccessCrm") === "on" : true;
  const canManageWalkInsFlag = role === "branch_admin" ? formData.get("canManageWalkIns") === "on" : true;
  const canManagePickupDeliveryFlag = role === "branch_admin" ? formData.get("canManagePickupDelivery") === "on" : true;
  const canManageCourierFlag = role === "branch_admin" ? formData.get("canManageCourier") === "on" : true;
  const canWaiveServiceFeeFlag = role === "branch_admin" ? formData.get("canWaiveServiceFee") === "on" : true;
  const canManageRepairPricingFlag = role === "branch_admin" ? formData.get("canManageRepairPricing") === "on" : true;
  const canEditRepairPriceFlag = role === "branch_admin" ? formData.get("canEditRepairPrice") === "on" : true;
  const canManageManualChecklistsFlag = role === "technician" ? formData.get("canManageManualChecklists") === "on" : true;
  const phone = formData.has("phone") ? str(formData, "phone") : user.phone;

  if (role === "technician") {
    const technicianBranchIds = listStr(formData, "technicianBranchIds");
    const linkingExisting = str(formData, "technicianLinkMode") === "existing";
    if (!technicianId) {
      // No linked Technician record yet — create one now with the chosen
      // branch(es) and link it.
      if (technicianBranchIds.length > 0) {
        const created = await queryOne<{ id: string }>(
          "insert into technicians (name, contact_number, email, employment_status, branch_ids) values ($1,'',$2,'full_time',$3) returning id",
          [name, email || user.email, technicianBranchIds]
        );
        technicianId = created!.id;
      }
    } else if (!linkingExisting) {
      // Already linked, and this form is in "new/edit branches" mode —
      // update that Technician record's branches in place rather than
      // spawning a new one on every edit. When instead linking to an
      // *existing* technician picked from the list, its branches are
      // managed from Settings > Technicians and must not be touched here.
      await query("update technicians set branch_ids=$1 where id=$2", [technicianBranchIds, technicianId]);
    }
  }

  if (password) {
    const passwordHash = await bcrypt.hash(password, 10);
    await query(
      "update users set name=$1, email=$2, password_hash=$3, role=$4, technician_id=$5, rider_id=$6, assigned_branch_ids=$7, can_manage_requests=$8, can_delete_requests=$9, can_view_all_branches=$10, can_access_crm=$11, can_manage_walkins=$12, can_waive_service_fee=$13, can_manage_repair_pricing=$14, can_edit_repair_price=$15, can_manage_manual_checklists=$16, phone=$17, can_manage_pickup_delivery=$19, can_view_sales=$20, can_manage_courier=$21 where id=$18",
      [
        name,
        email || user.email,
        passwordHash,
        role,
        role === "technician" ? technicianId : null,
        riderId,
        assignedBranchIds,
        canManageRequests,
        canDeleteRequests,
        canViewAllBranches,
        canAccessCrmFlag,
        canManageWalkInsFlag,
        canWaiveServiceFeeFlag,
        canManageRepairPricingFlag,
        canEditRepairPriceFlag,
        canManageManualChecklistsFlag,
        phone,
        userId,
        canManagePickupDeliveryFlag,
        canViewSalesFlag,
        canManageCourierFlag,
      ]
    );
  } else {
    await query(
      "update users set name=$1, email=$2, role=$3, technician_id=$4, rider_id=$5, assigned_branch_ids=$6, can_manage_requests=$7, can_delete_requests=$8, can_view_all_branches=$9, can_access_crm=$10, can_manage_walkins=$11, can_waive_service_fee=$12, can_manage_repair_pricing=$13, can_edit_repair_price=$14, can_manage_manual_checklists=$15, phone=$16, can_manage_pickup_delivery=$18, can_view_sales=$19, can_manage_courier=$20 where id=$17",
      [
        name,
        email || user.email,
        role,
        role === "technician" ? technicianId : null,
        riderId,
        assignedBranchIds,
        canManageRequests,
        canDeleteRequests,
        canViewAllBranches,
        canAccessCrmFlag,
        canManageWalkInsFlag,
        canWaiveServiceFeeFlag,
        canManageRepairPricingFlag,
        canEditRepairPriceFlag,
        canManageManualChecklistsFlag,
        phone,
        userId,
        canManagePickupDeliveryFlag,
        canViewSalesFlag,
        canManageCourierFlag,
      ]
    );
  }
  await logActivity("user", userId, `${actor.name} updated staff account "${name}" (${email || user.email})`, actor.name);
  revalidatePath("/admin/users");
  revalidatePath("/admin/technicians");
  revalidatePath("/admin/riders");
}

export async function toggleUserActive(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const userId = str(formData, "id");
  if (userId === actor.id) return; // can't lock yourself out
  const updated = await queryOne<{ name: string; active: boolean }>(
    "update users set active = not active where id=$1 returning name, active",
    [userId]
  );
  if (updated) {
    await logActivity("user", userId, `${actor.name} ${updated.active ? "activated" : "deactivated"} staff account "${updated.name}"`, actor.name);
  }
  revalidatePath("/admin/users");
}

export async function deleteUser(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const userId = str(formData, "id");
  if (userId === actor.id) return; // can't delete yourself

  const users = await getUsers();
  const target = users.find((u) => u.id === userId);
  if (!target) return;
  // Never allow deleting the last active Owner Admin — that would lock
  // everyone out of Settings and user management entirely.
  if (target.role === "owner_admin" && users.filter((u) => u.role === "owner_admin" && u.active).length <= 1) return;

  await query("delete from users where id=$1", [userId]);
  await logActivity("user", userId, `${actor.name} deleted staff account "${target.name}" (${target.email})`, actor.name);
  revalidatePath("/admin/users");
}

// ---------- Branches ----------

// Parses an optional decimal-coordinate field (lat or lng) — blank means
// "no exact pin set, fall back to geocoding the address text."
function floatOrNull(fd: FormData, key: string): number | null {
  const raw = str(fd, key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// Both branch actions report back to BranchManager instead of failing
// silently: a save that threw (e.g. the lat/lng columns missing before
// migration 0068 was applied) used to look exactly like a success — the form
// reset and the pin quietly didn't stick.
export type BranchSaveResult = { ok: true; lat: number | null; lng: number | null } | { ok: false; error: string };

export async function createBranch(formData: FormData): Promise<BranchSaveResult> {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return { ok: false, error: "Only the owner account can edit branches." };
  const name = str(formData, "name");
  if (!name) return { ok: false, error: "Branch name is required." };
  const lat = floatOrNull(formData, "lat");
  const lng = floatOrNull(formData, "lng");
  let created: { id: string } | null;
  try {
    created = await queryOne<{ id: string }>(
      "insert into branches (name, address, contact_number, lat, lng) values ($1,$2,$3,$4,$5) returning id",
      [name, str(formData, "address"), str(formData, "contactNumber"), lat, lng]
    );
  } catch (e) {
    return { ok: false, error: `Couldn't save branch: ${e instanceof Error ? e.message : String(e)}` };
  }
  await logActivity("branch", created!.id, `${actor.name} added branch "${name}"`, actor.name);
  revalidatePath("/admin/branches");
  // Branch name/address/contact number is shown across the public site — the
  // footer (every page, via the (site) layout), the Branches page, Contact
  // page, and every service-mode form's branch picker — so a branch edit
  // needs the whole public route group revalidated, not just /admin/branches.
  revalidatePath("/", "layout");
  return { ok: true, lat, lng };
}

export async function updateBranch(formData: FormData): Promise<BranchSaveResult> {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return { ok: false, error: "Only the owner account can edit branches." };
  const branchId = str(formData, "id");
  const name = str(formData, "name");
  if (!name) return { ok: false, error: "Branch name is required." };
  const lat = floatOrNull(formData, "lat");
  const lng = floatOrNull(formData, "lng");
  try {
    await query("update branches set name=$1, address=$2, contact_number=$3, lat=$4, lng=$5 where id=$6", [
      name,
      str(formData, "address"),
      str(formData, "contactNumber"),
      lat,
      lng,
      branchId,
    ]);
  } catch (e) {
    return { ok: false, error: `Couldn't save branch: ${e instanceof Error ? e.message : String(e)}` };
  }
  await logActivity("branch", branchId, `${actor.name} updated branch "${name}"`, actor.name);
  revalidatePath("/admin/branches");
  revalidatePath("/", "layout");
  return { ok: true, lat, lng };
}

export async function toggleBranchActive(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const branchId = str(formData, "id");
  const updated = await queryOne<{ name: string; active: boolean }>(
    "update branches set active = not active where id=$1 returning name, active",
    [branchId]
  );
  if (updated) {
    await logActivity("branch", branchId, `${actor.name} ${updated.active ? "activated" : "deactivated"} branch "${updated.name}"`, actor.name);
  }
  revalidatePath("/admin/branches");
  revalidatePath("/", "layout");
}

// ---------- Technicians ----------

function earningsSharePercentFromForm(formData: FormData) {
  const raw = str(formData, "earningsSharePercent");
  return raw ? Math.min(100, Math.max(0, Number(raw) || 50)) : 50;
}

export async function createTechnician(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const name = str(formData, "name");
  if (!name) return;
  const created = await queryOne<{ id: string }>(
    "insert into technicians (name, contact_number, email, employment_status, branch_ids, earnings_share_percent, can_pickup_delivery) values ($1,$2,$3,$4,$5,$6,$7) returning id",
    [
      name,
      str(formData, "contactNumber"),
      str(formData, "email"),
      str(formData, "employmentStatus") || "full_time",
      listStr(formData, "branchIds"),
      earningsSharePercentFromForm(formData),
      formData.has("canPickupDelivery"),
    ]
  );
  await logActivity("technician", created!.id, `${actor.name} added technician "${name}"`, actor.name);
  revalidatePath("/admin/technicians");
}

export async function updateTechnician(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const techId = str(formData, "id");
  const name = str(formData, "name");
  if (!name) return;
  await query(
    "update technicians set name=$1, contact_number=$2, email=$3, employment_status=$4, branch_ids=$5, earnings_share_percent=$6, can_pickup_delivery=$7 where id=$8",
    [
      name,
      str(formData, "contactNumber"),
      str(formData, "email"),
      str(formData, "employmentStatus") || "full_time",
      listStr(formData, "branchIds"),
      earningsSharePercentFromForm(formData),
      formData.has("canPickupDelivery"),
      techId,
    ]
  );
  await logActivity("technician", techId, `${actor.name} updated technician "${name}"`, actor.name);
  revalidatePath("/admin/technicians");
}

export async function toggleTechnicianActive(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const techId = str(formData, "id");
  const updated = await queryOne<{ name: string; active: boolean }>(
    "update technicians set active = not active where id=$1 returning name, active",
    [techId]
  );
  if (updated) {
    await logActivity("technician", techId, `${actor.name} ${updated.active ? "activated" : "deactivated"} technician "${updated.name}"`, actor.name);
  }
  revalidatePath("/admin/technicians");
}

export async function deleteTechnician(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const techId = str(formData, "id");

  // Block deleting a technician who still has an open (not yet completed or
  // cancelled) job assigned — reassign or resolve those first, so a job
  // never silently ends up assigned-but-technician-less.
  const [requests, lookups, technicians] = await Promise.all([getRequests(), getLookups(), getTechnicians()]);
  const openStatusIds = new Set(
    lookups.filter((l) => l.kind === "request_status" && l.label !== "Completed" && l.label !== "Cancelled").map((l) => l.id)
  );
  const hasOpenJob = requests.some((r) => r.assignedTechnicianId === techId && openStatusIds.has(r.statusId));
  if (hasOpenJob) return;

  const target = technicians.find((t) => t.id === techId);
  // Any login linked to this technician stays (technician_id just becomes
  // null, per the FK's on delete set null) — past job history keeps its
  // technician_name snapshot regardless, so nothing here erases records.
  await query("delete from technicians where id=$1", [techId]);
  await logActivity("technician", techId, `${actor.name} deleted technician "${target?.name ?? techId}"`, actor.name);
  revalidatePath("/admin/technicians");
  revalidatePath("/admin/users");
}

// ---------- Riders (Pickup & Delivery couriers — separate role from Technician) ----------

export async function createRider(formData: FormData) {
  // Owner-only, same as the Admin > Riders page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const name = str(formData, "name");
  if (!name) return;
  const created = await queryOne<{ id: string }>(
    "insert into riders (name, contact_number, email, branch_id, vehicle) values ($1,$2,$3,$4,$5) returning id",
    [name, str(formData, "contactNumber"), str(formData, "email"), str(formData, "branchId") || null, str(formData, "vehicle") || "motorcycle"]
  );
  await logActivity("rider", created!.id, `${actor.name} added rider "${name}"`, actor.name);
  revalidatePath("/admin/riders");
}

export async function updateRider(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const riderId = str(formData, "id");
  const name = str(formData, "name");
  if (!name) return;
  await query("update riders set name=$1, contact_number=$2, email=$3, branch_id=$4, vehicle=$5 where id=$6", [
    name,
    str(formData, "contactNumber"),
    str(formData, "email"),
    str(formData, "branchId") || null,
    str(formData, "vehicle") || "motorcycle",
    riderId,
  ]);
  await logActivity("rider", riderId, `${actor.name} updated rider "${name}"`, actor.name);
  revalidatePath("/admin/riders");
}

export async function toggleRiderActive(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const riderId = str(formData, "id");
  const updated = await queryOne<{ name: string; active: boolean }>(
    "update riders set active = not active where id=$1 returning name, active",
    [riderId]
  );
  if (updated) {
    await logActivity("rider", riderId, `${actor.name} ${updated.active ? "activated" : "deactivated"} rider "${updated.name}"`, actor.name);
  }
  revalidatePath("/admin/riders");
}

// Admin override for a rider's on-duty status — e.g. a rider forgot to
// toggle off before going home, and support needs to correct it so the
// public booking check and the Pickup & Delivery board stop counting them
// as available.
export async function adminSetRiderOnDuty(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const riderId = str(formData, "id");
  const updated = await queryOne<{ name: string; on_duty: boolean }>(
    "update riders set on_duty = not on_duty where id=$1 returning name, on_duty",
    [riderId]
  );
  if (updated) {
    await logActivity(
      "rider",
      riderId,
      `${actor.name} set rider "${updated.name}" ${updated.on_duty ? "on duty" : "off duty"}`,
      actor.name
    );
  }
  revalidatePath("/admin/riders");
  revalidatePath("/admin/pickup-delivery");
}

// The rider's own on-duty toggle (My Jobs page) — "I'm on shift and can
// take jobs" vs "I'm off shift". Separate from the admin-controlled
// `active` account flag above. Only the logged-in rider can flip their own
// status.
export async function setRiderOnDuty(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return;
  const onDuty = str(formData, "onDuty") === "true";
  await query("update riders set on_duty=$1 where id=$2", [onDuty, user.riderId]);
  revalidatePath("/rider");
  revalidatePath("/admin/riders");
  revalidatePath("/admin/pickup-delivery");
}

export async function deleteRider(formData: FormData): Promise<{ ok: true } | { ok: false; error: string }> {
  const actor = await requireRole("owner_admin");
  if (!actor) return { ok: false, error: "Only the owner admin can delete riders." };

  const riderId = str(formData, "id");

  // Block deleting a rider still assigned to an in-flight pickup or delivery
  // leg — same reasoning as deleteTechnician: reassign first rather than
  // silently leaving a job's rider field pointing nowhere. Cancelled and
  // Completed jobs never block: nothing is left for the rider to do on them.
  const [requests, lookups] = await Promise.all([getRequests(), getLookups()]);
  const closedStatusIds = new Set(
    lookups.filter((l) => l.kind === "request_status" && (l.label === "Completed" || l.label === "Cancelled")).map((l) => l.id)
  );
  const blocking = requests.filter(
    (r) =>
      r.fulfillmentMode === "pickup_delivery" &&
      !closedStatusIds.has(r.statusId) &&
      ((r.pickupRiderId === riderId && !r.pickedUpAt) || (r.deliveryRiderId === riderId && !r.deliveredAt))
  );
  if (blocking.length > 0) {
    const refs = blocking.map((r) => r.reference).join(", ");
    return {
      ok: false,
      error: `This rider is still assigned to ${refs}. Reassign or cancel ${blocking.length === 1 ? "that job" : "those jobs"} first, then delete.`,
    };
  }

  const target = (await getRiders()).find((r) => r.id === riderId);
  await query("delete from riders where id=$1", [riderId]);
  await logActivity("rider", riderId, `${actor.name} deleted rider "${target?.name ?? riderId}"`, actor.name);
  revalidatePath("/admin/riders");
  revalidatePath("/admin/users");
  return { ok: true };
}

// Admin assigns (or reassigns) a rider to a request's pickup leg — manual,
// branch-wide (any active rider, not scoped to the request's own branch),
// per how Ceejay wants dispatch to work for now.
export async function assignPickupRider(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManagePickupDelivery(user)) return;

  const requestId = str(formData, "requestId");
  const riderId = str(formData, "riderId");
  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery" || !riderId) return;
  // Can't dispatch a rider for a booking that hasn't paid its Booking &
  // Diagnostic Fee yet — the UI already hides this job until then, this is
  // just the server-side backstop.
  if (req.downpaymentRequired && req.downpaymentStatus !== "paid") return;

  await query("update home_service_requests set pickup_rider_id=$1, pickup_rider_accepted_at=null where id=$2", [riderId, requestId]);
  const riderRow = await queryOne<{ name: string }>("select name from riders where id=$1", [riderId]);
  await logActivity("home_service_request", requestId, `Pickup rider assigned: ${riderRow?.name ?? riderId} (by ${user?.name ?? ""}) — awaiting rider's Accept`, user?.name ?? "Admin");
  await notifyRider(riderId, `New pickup: ${req.reference} — ${req.customerName}, ${req.street}, ${req.city}`, `/rider`);
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
}

// Same as assignPickupRider, but only meaningful once the repair itself is
// done (pickupDeliveryStage === "ready_for_delivery" or later, e.g. an admin
// correcting an already-assigned rider) — re-checked here as a server-side
// backstop, since a delivery rider dispatched before the repair is actually
// done would hand back a device that was never fixed.
const DELIVERY_NOT_READY_STAGES = new Set<PickupDeliveryStage>([
  "requested",
  "pickup_assigned",
  "pickup_started",
  "picked_up",
  "heading_to_shop",
  "at_shop",
]);

export async function assignDeliveryRider(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManagePickupDelivery(user)) return;

  const requestId = str(formData, "requestId");
  const riderId = str(formData, "riderId");
  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery" || !riderId) return;
  const statusLbl = (await getLookups()).find((l) => l.id === req.statusId)?.label;
  const stage = pickupDeliveryStage(req, statusLbl);
  if (!stage || DELIVERY_NOT_READY_STAGES.has(stage)) return;

  await query("update home_service_requests set delivery_rider_id=$1, delivery_rider_accepted_at=null where id=$2", [riderId, requestId]);
  const riderRow = await queryOne<{ name: string }>("select name from riders where id=$1", [riderId]);
  await logActivity("home_service_request", requestId, `Delivery rider assigned: ${riderRow?.name ?? riderId} (by ${user?.name ?? ""}) — awaiting rider's Accept`, user?.name ?? "Admin");
  await notifyRider(riderId, `New delivery: ${req.reference} — ${req.customerName}, ${req.street}, ${req.city}`, `/rider`);
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
}

// The rider's own actions (app/rider) — a single dropdown per leg (see
// RiderStatusUpdateForm) instead of one button per step, so the rider picks
// a status directly rather than clicking through steps in order. Each leg
// still moves through the same checkpoints — On The Way -> has the device ->
// arrived (shop or customer) — just settable in any order the rider picks;
// each branch below only writes its own timestamp, and only if not already
// set, so re-selecting an earlier status from the dropdown is a harmless no-op
// rather than erasing a later one.

export type PickupRiderStatus = "on_the_way" | "picked_up" | "heading_to_shop" | "delivered_to_branch";
export type RiderStatusResult = { ok: true } | { ok: false; error: string };

// A rider must Accept a job (assigned by admin) before they can start the
// trip for it — Decline clears the assignment back to the unassigned pool
// rather than leaving a "declined" flag on a job nobody's working, so it
// shows back up for admin to hand to someone else. Blocked once the leg has
// actually started (pickupStartedAt/outForDeliveryAt set) — accidentally
// declining a trip already in progress would strand the customer.
export async function riderAcceptPickup(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return;
  const requestId = str(formData, "requestId");
  const req = await getRequestById(requestId);
  if (!req || req.pickupRiderId !== user.riderId || req.pickupRiderAcceptedAt) return;

  await query("update home_service_requests set pickup_rider_accepted_at=now() where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `Rider ${user.name} accepted the pickup job`, user.name);
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
}

export async function riderDeclinePickup(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return;
  const requestId = str(formData, "requestId");
  const req = await getRequestById(requestId);
  if (!req || req.pickupRiderId !== user.riderId || req.pickupStartedAt) return;

  await query("update home_service_requests set pickup_rider_id=null, pickup_rider_accepted_at=null where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `Rider ${user.name} declined the pickup job — back to the unassigned pool`, user.name);
  await notifyAdmins("request_in_progress", requestId, `${user.name} declined the pickup for ${req.reference} (${req.customerName}) — needs reassignment.`);
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
}

export async function riderAcceptDelivery(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return;
  const requestId = str(formData, "requestId");
  const req = await getRequestById(requestId);
  if (!req || req.deliveryRiderId !== user.riderId || req.deliveryRiderAcceptedAt) return;

  await query("update home_service_requests set delivery_rider_accepted_at=now() where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `Rider ${user.name} accepted the delivery job`, user.name);
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
}

export async function riderDeclineDelivery(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return;
  const requestId = str(formData, "requestId");
  const req = await getRequestById(requestId);
  if (!req || req.deliveryRiderId !== user.riderId || req.outForDeliveryAt) return;

  await query("update home_service_requests set delivery_rider_id=null, delivery_rider_accepted_at=null where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `Rider ${user.name} declined the delivery job — back to the unassigned pool`, user.name);
  await notifyAdmins("request_in_progress", requestId, `${user.name} declined the delivery for ${req.reference} (${req.customerName}) — needs reassignment.`);
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
}

// Where a picked-up device should be brought: the nearest active physical
// branch (by pin) to the customer's pin, or — without pins on both sides —
// the first active physical branch. Null only when no branch has an address.
async function pickDestinationBranch(req: HomeServiceRequest): Promise<{ id: string; name: string } | null> {
  const physicalBranches = (await getBranches()).filter((b) => b.active && b.address);
  // The branch recommended at booking (nearest, or the owner's share split)
  // wins; distance is only the fallback for bookings that predate it.
  const recommended = req.pickupDeliveryNearestBranchId ? physicalBranches.find((b) => b.id === req.pickupDeliveryNearestBranchId) : null;
  if (recommended) return { id: recommended.id, name: recommended.name };
  const ranked = physicalBranches
    .filter((b) => b.lat !== null && b.lng !== null && req.lat !== null && req.lng !== null)
    .map((b) => ({ b, d: distanceKm({ lat: req.lat!, lng: req.lng! }, { lat: b.lat!, lng: b.lng! }) }))
    .sort((a, z) => a.d - z.d);
  const chosen = ranked[0]?.b ?? physicalBranches[0] ?? null;
  return chosen ? { id: chosen.id, name: chosen.name } : null;
}

export async function riderUpdatePickupStatus(_prev: RiderStatusResult | undefined, formData: FormData): Promise<RiderStatusResult> {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return { ok: false, error: "Not signed in as a rider." };

  const requestId = str(formData, "requestId");
  const status = str(formData, "status") as PickupRiderStatus;
  const req = await getRequestById(requestId);
  if (!req || req.pickupRiderId !== user.riderId) return { ok: false, error: "This job isn't assigned to you." };

  switch (status) {
    case "on_the_way": {
      if (req.pickupStartedAt) break;
      if (!req.pickupRiderAcceptedAt) return { ok: false, error: "Please accept this job before starting the trip." };
      await query("update home_service_requests set pickup_started_at=now() where id=$1", [requestId]);
      await logActivity("home_service_request", requestId, `Rider ${user.name} is on the way to pick up the device`, user.name);
      if (req.customerId) {
        sendCustomerPush(
          req.customerId,
          "Your rider is on the way",
          `The rider is on the way to pick up your device for repair ${req.reference}.`,
          `/track?reference=${encodeURIComponent(req.reference)}&phone=${encodeURIComponent(req.phone)}`,
        ).catch(() => {});
      }
      if (req.email && emailConfigured()) {
        try {
          await sendTrackingLinkEmail(req.email, { customerName: req.customerName, reference: req.reference, phone: req.phone, stage: "heading_to_pickup" });
        } catch {
          // Best-effort — never blocks the rider's status update.
        }
      }
      break;
    }
    case "picked_up": {
      if (req.pickedUpAt) break;

      // Full device-condition checklist (same rows as the Home Service
      // pre-repair checklist, see PICKUP_CONDITION_TEMPLATE) — every item
      // needs a Pass/Fail/N/A, so a rider can't rush past a step they forgot
      // to check. Field names: condition_<key>, condition_notes_<key>.
      const checklist: DeviceConditionChecklist = { items: {} };
      for (const item of PICKUP_CONDITION_TEMPLATE) {
        const result = str(formData, `condition_${item.key}`);
        if ((PICKUP_CONDITION_RESULTS as readonly string[]).includes(result)) {
          checklist.items[item.key] = { result: result as PickupConditionResult, notes: str(formData, `condition_notes_${item.key}`) };
        }
      }
      const missingItem = PICKUP_CONDITION_TEMPLATE.find((item) => !checklist.items[item.key]);
      if (missingItem) return { ok: false, error: `Please mark "${missingItem.label}" (and every other checklist item) before marking it picked up.` };
      const existingDamageNotes = str(formData, "existingDamageNotes");
      if (existingDamageNotes) checklist.existingDamageNotes = existingDamageNotes;

      // Labeled photos — front/back/left/right/top/bottom each required, a
      // damage close-up only if there's actually damage to show.
      const photoSlots: { key: string; label: string; required: boolean }[] = [
        { key: "front", label: "the front", required: true },
        { key: "back", label: "the back", required: true },
        { key: "left", label: "the left side", required: true },
        { key: "right", label: "the right side", required: true },
        { key: "top", label: "the top", required: true },
        { key: "bottom", label: "the bottom", required: true },
        { key: "damage", label: "the damaged area(s)", required: false },
      ];
      const photos: PickupPhoto[] = [];
      for (const slot of photoSlots) {
        const dataUrl = str(formData, `photo_${slot.key}`);
        if (!dataUrl) {
          if (slot.required) return { ok: false, error: `Please take a photo of ${slot.label}.` };
          continue;
        }
        photos.push({ label: slot.label, dataUrl });
      }

      // Destination branch — decided here, the moment the rider has the
      // device, so the card can tell them where to bring it right away
      // instead of asking at the "On The Way to Branch" step. The rider can
      // still redirect (riderUpdateDestinationBranch), so a wrong guess
      // costs one tap.
      let destinationBranchId = req.deliveredBranchId;
      let destinationBranchName: string | null = null;
      if (!destinationBranchId) {
        const chosen = await pickDestinationBranch(req);
        destinationBranchId = chosen?.id ?? null;
        destinationBranchName = chosen?.name ?? null;
      }

      await query(
        "update home_service_requests set picked_up_at=now(), pickup_signature_data_url=$1, pickup_photo_data_url=$2, pickup_condition_checklist=$3, pickup_photos=$4, pickup_security_seal=$5, delivered_branch_id=coalesce(delivered_branch_id, $6) where id=$7",
        [
          str(formData, "signatureDataUrl") || null,
          photos[0]?.dataUrl ?? null,
          JSON.stringify(checklist),
          JSON.stringify(photos),
          str(formData, "securitySeal") || null,
          destinationBranchId,
          requestId,
        ]
      );
      await logActivity(
        "home_service_request",
        requestId,
        `Picked up by rider ${user.name} — condition checklist and ${photos.length} photo(s) recorded${destinationBranchName ? `; bring to ${destinationBranchName} branch` : ""}`,
        user.name
      );
      break;
    }
    case "heading_to_shop": {
      if (req.headingToShopAt) break;
      // The card's "Bring the device to" box is the source of truth; the
      // form only sends a branch when the rider is picking one explicitly.
      // Jobs picked up before destinations were auto-assigned have neither,
      // so pick one here the same way rather than blocking the rider.
      const destinationBranchId = str(formData, "deliveredBranchId") || req.deliveredBranchId || (await pickDestinationBranch(req))?.id || null;
      if (!destinationBranchId) return { ok: false, error: "No active branch to bring the device to — please ask the admin to set one up." };
      await query("update home_service_requests set heading_to_shop_at=now(), delivered_branch_id=$1 where id=$2", [
        destinationBranchId,
        requestId,
      ]);
      await logActivity("home_service_request", requestId, `Rider ${user.name} is on the way to the branch with the device`, user.name);
      if (req.email && emailConfigured()) {
        try {
          await sendTrackingLinkEmail(req.email, { customerName: req.customerName, reference: req.reference, phone: req.phone, stage: "heading_to_shop" });
        } catch {
          // Best-effort — never blocks the rider's status update.
        }
      }
      break;
    }
    case "delivered_to_branch": {
      if (req.receivedAtShopAt) break;
      const deliveredBranchId = str(formData, "deliveredBranchId") || req.deliveredBranchId;
      if (!deliveredBranchId) return { ok: false, error: "Please select which branch you delivered the device to." };
      await query("update home_service_requests set received_at_shop_at=now(), delivered_branch_id=$1 where id=$2", [deliveredBranchId, requestId]);
      await logActivity("home_service_request", requestId, `Device delivered to the shop by rider ${user.name}`, user.name);
      await notifyAdmins(
        "request_in_progress",
        requestId,
        `${user.name} brought ${req.reference} (${req.customerName}) to the shop — ready to assign a technician.`
      );
      break;
    }
    default:
      return { ok: false, error: "Invalid status." };
  }
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
  return { ok: true };
}

// A rider can be handed several pickups in a row (a new one is often assigned
// while they're still out on the first). They collect every device first, then
// bring them all to the branch together — this applies one branch-leg step to
// each of the devices they're carrying with a single tap, running the same
// per-device logic (and customer emails) as the individual status dropdown.
export async function riderBringDevicesToBranch(
  requestIds: string[],
  step: "heading_to_shop" | "delivered_to_branch",
): Promise<RiderStatusResult> {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return { ok: false, error: "Not signed in as a rider." };
  const ids = Array.from(new Set(requestIds.filter(Boolean)));
  if (ids.length === 0) return { ok: false, error: "No devices selected." };
  if (step !== "heading_to_shop" && step !== "delivered_to_branch") return { ok: false, error: "Invalid step." };

  const failures: string[] = [];
  for (const id of ids) {
    const req = await getRequestById(id);
    if (!req || req.pickupRiderId !== user.riderId) {
      failures.push("A job isn't assigned to you.");
      continue;
    }
    // Only devices already in hand and not yet handed over at the shop.
    if (!req.pickedUpAt || req.receivedAtShopAt) continue;
    const fd = new FormData();
    fd.set("requestId", id);
    fd.set("status", step);
    const result = await riderUpdatePickupStatus(undefined, fd);
    if (!result.ok) failures.push(`${req.reference}: ${result.error}`);
  }
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  return failures.length ? { ok: false, error: failures.join(" ") } : { ok: true };
}

export async function riderBringDevicesToBranchAction(_prev: RiderStatusResult | undefined, formData: FormData): Promise<RiderStatusResult> {
  const step = str(formData, "step") === "delivered_to_branch" ? "delivered_to_branch" : "heading_to_shop";
  return riderBringDevicesToBranch(formData.getAll("requestId").map(String), step);
}

// Lets the rider redirect to a different branch mid-trip — e.g. told to
// bring it to Greenhills instead of Cubao after already leaving. Separate
// from the "On The Way to Branch" step in riderUpdatePickupStatus above,
// which only writes delivered_branch_id the first time (it no-ops once
// heading_to_shop_at is set); this one is always available for as long as
// the rider is actually still heading there, and never touches the
// timestamps. /track and the admin board both read delivered_branch_id
// fresh on every load, so the change shows up immediately — no new link,
// no extra email, same tracking page the customer already has.
export async function riderUpdateDestinationBranch(_prev: RiderStatusResult | undefined, formData: FormData): Promise<RiderStatusResult> {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return { ok: false, error: "Not signed in as a rider." };

  const requestId = str(formData, "requestId");
  const deliveredBranchId = str(formData, "deliveredBranchId");
  if (!deliveredBranchId) return { ok: false, error: "Please select a branch." };

  const req = await getRequestById(requestId);
  if (!req || req.pickupRiderId !== user.riderId) return { ok: false, error: "This job isn't assigned to you." };
  // Allowed from the moment the rider has the device (the destination is
  // auto-picked at "Picked Up") until it's handed over at the shop.
  if (!req.pickedUpAt || req.receivedAtShopAt) {
    return { ok: false, error: "You can only change the destination branch while you have the device and haven't reached the shop yet." };
  }
  if (deliveredBranchId === req.deliveredBranchId) return { ok: true };

  await query("update home_service_requests set delivered_branch_id=$1 where id=$2", [deliveredBranchId, requestId]);
  await logActivity("home_service_request", requestId, `Rider ${user.name} redirected to a different branch mid-trip`, user.name);
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
  return { ok: true };
}

export type DeliveryRiderStatus = "on_the_way" | "delivered";

export async function riderUpdateDeliveryStatus(_prev: RiderStatusResult | undefined, formData: FormData): Promise<RiderStatusResult> {
  const user = await getCurrentUser();
  if (!user || user.role !== "rider" || !user.riderId) return { ok: false, error: "Not signed in as a rider." };

  const requestId = str(formData, "requestId");
  const status = str(formData, "status") as DeliveryRiderStatus;
  const req = await getRequestById(requestId);
  if (!req || req.deliveryRiderId !== user.riderId) return { ok: false, error: "This job isn't assigned to you." };

  switch (status) {
    case "on_the_way": {
      if (req.outForDeliveryAt) break;
      if (!req.deliveryRiderAcceptedAt) return { ok: false, error: "Please accept this job before starting the trip." };
      const statusLbl = (await getLookups()).find((l) => l.id === req.statusId)?.label;
      const stage = pickupDeliveryStage(req, statusLbl);
      if (!stage || DELIVERY_NOT_READY_STAGES.has(stage)) {
        return { ok: false, error: "This device isn't marked repaired yet — please check with the shop before starting the delivery trip." };
      }
      await query("update home_service_requests set out_for_delivery_at=now() where id=$1", [requestId]);
      await logActivity("home_service_request", requestId, `Rider ${user.name} is on the way to deliver the device`, user.name);
      if (req.customerId) {
        sendCustomerPush(
          req.customerId,
          "Your device is on its way",
          `The rider is on the way to deliver your device for repair ${req.reference}.`,
          `/track?reference=${encodeURIComponent(req.reference)}&phone=${encodeURIComponent(req.phone)}`,
        ).catch(() => {});
      }
      // Same courtesy as the pickup leg: an email with the live-tracking
      // link so the customer knows the repaired device is heading back.
      if (req.email && emailConfigured()) {
        try {
          await sendTrackingLinkEmail(req.email, { customerName: req.customerName, reference: req.reference, phone: req.phone, stage: "out_for_delivery" });
        } catch {
          // Best-effort — never blocks the rider's status update.
        }
      }
      break;
    }
    case "delivered":
      if (req.deliveredAt) break;
      await query("update home_service_requests set delivered_at=now(), delivery_signature_data_url=$1 where id=$2", [
        str(formData, "signatureDataUrl") || null,
        requestId,
      ]);
      await logActivity("home_service_request", requestId, `Delivered by rider ${user.name}`, user.name);
      await notifyAdmins("request_in_progress", requestId, `${user.name} delivered ${req.reference} (${req.customerName}) to the customer.`);
      if (req.email && emailConfigured()) {
        try {
          await sendTrackingLinkEmail(req.email, { customerName: req.customerName, reference: req.reference, phone: req.phone, stage: "delivered" });
        } catch {
          // Best-effort — never blocks the rider's status update.
        }
      }
      break;
    default:
      return { ok: false, error: "Invalid status." };
  }
  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
  return { ok: true };
}

// Unboxing video — recorded in-app (components/UnboxingVideoRecorder.tsx)
// by the technician when a Pickup & Delivery package is opened at the shop.
// The browser uploads straight to Supabase Storage through a signed URL
// minted here (the file never passes through a server action), then
// reports the stored path back so it can be attached to the request and
// the customer told to watch it on /track.

export type UnboxingUploadTarget = { ok: true; uploadUrl: string; path: string } | { ok: false; error: string };
export type UnboxingSaveResult = { ok: true } | { ok: false; error: string };

function canRecordUnboxing(user: Awaited<ReturnType<typeof getCurrentUser>>) {
  return !!user && (user.role === "technician" || canManagePickupDelivery(user));
}

export async function createUnboxingUploadUrl(requestId: string, contentType: string): Promise<UnboxingUploadTarget> {
  const user = await getCurrentUser();
  if (!canRecordUnboxing(user)) return { ok: false, error: "Please sign in as a technician or admin to record this." };
  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery") return { ok: false, error: "Request not found." };
  if (!req.receivedAtShopAt) return { ok: false, error: "The device hasn't been received at the shop yet." };
  if (!contentType.startsWith("video/")) return { ok: false, error: "Only video recordings can be uploaded here." };
  if (!storageConfigured()) {
    return { ok: false, error: "Video storage isn't set up yet — SUPABASE_SERVICE_ROLE_KEY needs to be configured." };
  }
  const ext = contentType.includes("mp4") ? "mp4" : contentType.includes("quicktime") ? "mov" : "webm";
  const path = `${requestId}/${Date.now()}.${ext}`;
  try {
    return { ok: true, uploadUrl: await createSignedUploadUrl(path), path };
  } catch {
    return { ok: false, error: "Couldn't prepare the upload — please try again in a moment." };
  }
}

export async function saveUnboxingVideo(requestId: string, path: string, contentType: string, durationSeconds: number): Promise<UnboxingSaveResult> {
  const user = await getCurrentUser();
  if (!canRecordUnboxing(user)) return { ok: false, error: "Please sign in as a technician or admin to record this." };
  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery") return { ok: false, error: "Request not found." };
  // Only a path createUnboxingUploadUrl could have minted for this request.
  if (!/^[0-9a-f-]+\/\d+\.(mp4|mov|webm)$/i.test(path) || !path.startsWith(`${requestId}/`)) return { ok: false, error: "Invalid video path." };

  if (req.unboxingVideoPath && req.unboxingVideoPath !== path) {
    try {
      await deleteStorageObject(req.unboxingVideoPath);
    } catch {
      // Best-effort — an orphaned old file is a storage cost, not a correctness problem.
    }
  }
  // Saved as a draft: a replacement also goes back to draft, so a retake
  // is reviewed before the customer sees it (publishUnboxingVideo).
  await query(
    "update home_service_requests set unboxing_video_path=$1, unboxing_video_content_type=$2, unboxing_video_recorded_at=now(), unboxing_video_recorded_by=$3, unboxing_video_published_at=null where id=$4",
    [path, contentType, user!.name, requestId]
  );
  await logActivity("home_service_request", requestId, `Unboxing video recorded by ${user!.name} (${Math.round(durationSeconds)}s) — draft, not yet sent to the customer`, user!.name);
  revalidateUnboxingPaths(requestId);
  return { ok: true };
}

function revalidateUnboxingPaths(requestId: string) {
  revalidatePath("/technician");
  revalidatePath(`/technician/requests/${requestId}/unboxing`);
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/pickup-delivery/${requestId}`);
  revalidatePath("/track");
  revalidatePath("/my");
}

// "Send to Customer" — makes the draft visible on /track and My Bookings
// and tells the customer their device has arrived (push + email).
export async function publishUnboxingVideo(formData: FormData) {
  const user = await getCurrentUser();
  if (!canRecordUnboxing(user)) return;
  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  if (!req?.unboxingVideoPath || req.unboxingVideoPublishedAt) return;

  await query("update home_service_requests set unboxing_video_published_at=now() where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `Unboxing video sent to the customer by ${user!.name}`, user!.name);

  const trackUrl = `/track?reference=${encodeURIComponent(req.reference)}&phone=${encodeURIComponent(req.phone)}`;
  if (req.customerId) {
    sendCustomerPush(req.customerId, "Your device has arrived at the shop", `Watch the unboxing video for ${req.reference} on your tracking page.`, trackUrl).catch(
      () => {}
    );
  }
  if (req.email && emailConfigured()) {
    try {
      await sendTrackingLinkEmail(req.email, { customerName: req.customerName, reference: req.reference, phone: req.phone, stage: "unboxing_ready" });
    } catch {
      // Best-effort — the video is published either way.
    }
  }
  revalidateUnboxingPaths(requestId);
}

// Reverts an already-sent unboxing video back to a private draft — for when
// it was published by mistake (e.g. a test/demo booking). The recording
// itself is kept (unlike deleteUnboxingVideo), so it can be re-sent later;
// admin-only, since un-sending something the customer may have already
// gotten a push/email about is a corrective action, not routine review.
export async function unpublishUnboxingVideo(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManagePickupDelivery(user)) return;
  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  if (!req?.unboxingVideoPath || !req.unboxingVideoPublishedAt) return;

  await query("update home_service_requests set unboxing_video_published_at=null where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `Unboxing video unpublished (made private again) by ${user!.name}`, user!.name);
  revalidateUnboxingPaths(requestId);
}

// Admins can delete at any time; a technician only while it's still a
// draft (once the customer has been sent it, taking it back is an admin call).
export async function deleteUnboxingVideo(formData: FormData) {
  const user = await getCurrentUser();
  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  if (!req?.unboxingVideoPath) return;
  const isAdmin = canManagePickupDelivery(user);
  const isTechnicianOnDraft = !!user && user.role === "technician" && !req.unboxingVideoPublishedAt;
  if (!isAdmin && !isTechnicianOnDraft) return;
  try {
    await deleteStorageObject(req.unboxingVideoPath);
  } catch {
    // Still clear the reference — a dangling file is cheaper than a broken player.
  }
  await query(
    "update home_service_requests set unboxing_video_path=null, unboxing_video_content_type=null, unboxing_video_recorded_at=null, unboxing_video_recorded_by=null, unboxing_video_published_at=null where id=$1",
    [requestId]
  );
  await logActivity("home_service_request", requestId, `Unboxing video deleted by ${user!.name}`, user!.name);
  revalidateUnboxingPaths(requestId);
}

// Repair updates — a description plus any number of photos/videos the
// technician/admin posts to the customer while the repair is in progress
// (components/RequestUpdateComposer.tsx). Same browser → Storage upload
// shape as the unboxing video, in the request-updates bucket.

export async function createRequestUpdateUploadUrl(requestId: string, contentType: string): Promise<UnboxingUploadTarget> {
  const user = await getCurrentUser();
  if (!canRecordUnboxing(user)) return { ok: false, error: "Please sign in as a technician or admin to post updates." };
  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery") return { ok: false, error: "Request not found." };
  if (!req.receivedAtShopAt) return { ok: false, error: "Updates can be posted once the device is at the shop." };
  const isImage = contentType.startsWith("image/");
  const isVideo = contentType.startsWith("video/");
  if (!isImage && !isVideo) return { ok: false, error: "Only photos and videos can be attached." };
  if (!storageConfigured()) return { ok: false, error: "Media storage isn't set up yet — SUPABASE_SERVICE_ROLE_KEY needs to be configured." };
  const ext = isImage
    ? contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg"
    : contentType.includes("mp4") ? "mp4" : contentType.includes("quicktime") ? "mov" : "webm";
  const path = `${requestId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  try {
    return { ok: true, uploadUrl: await createSignedUploadUrl(path, UPDATES_BUCKET), path };
  } catch {
    return { ok: false, error: "Couldn't prepare the upload — please try again in a moment." };
  }
}

export type PostRequestUpdateResult = { ok: true } | { ok: false; error: string };

export async function postRequestUpdate(requestId: string, bodyInput: string, media: RequestUpdateMedia[]): Promise<PostRequestUpdateResult> {
  const user = await getCurrentUser();
  if (!canRecordUnboxing(user)) return { ok: false, error: "Please sign in as a technician or admin to post updates." };
  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery") return { ok: false, error: "Request not found." };
  const body = bodyInput.trim();
  if (!body && media.length === 0) return { ok: false, error: "Add a description, a photo, or a video first." };
  // Only paths createRequestUpdateUploadUrl could have minted for this request.
  const pathRe = new RegExp(`^${requestId}/\\d+-[a-z0-9]+\\.(jpg|png|webp|mp4|mov|webm)$`, "i");
  const clean: RequestUpdateMedia[] = [];
  for (const m of media) {
    if ((m.kind !== "photo" && m.kind !== "video") || typeof m.path !== "string" || !pathRe.test(m.path) || typeof m.contentType !== "string") {
      return { ok: false, error: "Invalid attachment." };
    }
    clean.push({ kind: m.kind, path: m.path, contentType: m.contentType });
  }

  await query(
    "insert into request_updates (request_id, body, media, posted_by, posted_by_user_id, posted_by_role) values ($1,$2,$3,$4,$5,$6)",
    [requestId, body, JSON.stringify(clean), user!.name, user!.id, user!.role]
  );
  const photos = clean.filter((m) => m.kind === "photo").length;
  const videos = clean.filter((m) => m.kind === "video").length;
  await logActivity(
    "home_service_request",
    requestId,
    `Repair update posted by ${user!.name} — ${photos} photo(s), ${videos} video(s)${body ? `: "${body.slice(0, 80)}${body.length > 80 ? "…" : ""}"` : ""}`,
    user!.name
  );

  const trackUrl = `/track?reference=${encodeURIComponent(req.reference)}&phone=${encodeURIComponent(req.phone)}`;
  if (req.customerId) {
    sendCustomerPush(req.customerId, "New update on your repair", body ? body.slice(0, 120) : `New photos/videos of your device for ${req.reference}.`, trackUrl).catch(
      () => {}
    );
  }
  if (req.email && emailConfigured()) {
    try {
      await sendTrackingLinkEmail(req.email, { customerName: req.customerName, reference: req.reference, phone: req.phone, stage: "repair_update" });
    } catch {
      // Best-effort — the update is posted either way.
    }
  }
  revalidateRequestUpdatePaths(requestId);
  return { ok: true };
}

// Admins can delete any update; a technician only their own.
export async function deleteRequestUpdate(formData: FormData) {
  const user = await getCurrentUser();
  const update = await getRequestUpdateById(str(formData, "id"));
  if (!update) return;
  const isAdmin = canManagePickupDelivery(user);
  const isOwnPost = !!user && user.role === "technician" && update.postedByUserId === user.id;
  if (!isAdmin && !isOwnPost) return;
  for (const m of update.media) {
    try {
      await deleteStorageObject(m.path, UPDATES_BUCKET);
    } catch {
      // Best-effort — an orphaned file is a storage cost, not a correctness problem.
    }
  }
  await query("delete from request_updates where id=$1", [update.id]);
  await logActivity("home_service_request", update.requestId, `Repair update deleted by ${user!.name}`, user!.name);
  revalidateRequestUpdatePaths(update.requestId);
}

function revalidateRequestUpdatePaths(requestId: string) {
  revalidatePath("/technician");
  revalidatePath(`/technician/requests/${requestId}/updates`);
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/pickup-delivery/${requestId}`);
  revalidatePath("/track");
  revalidatePath("/my");
}

export type ReportExceptionResult = { ok: true } | { ok: false; error: string };

// Pickup & Delivery "Phase 5" — Exception Handling (FINAL FLOW spec item
// 31). One shared action for every exception kind, usable by the rider
// (for a job assigned to them) or admin/branch staff (for any pickup_delivery
// request) — see components/ReportExceptionForm.tsx. Every kind gets a
// request_exceptions row recording who/when/why/evidence; "cancel" and
// "reschedule" additionally apply their real-world effect the same way the
// rest of the app already does for a status change / schedule edit.
export async function reportRequestException(_prev: ReportExceptionResult | undefined, formData: FormData): Promise<ReportExceptionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in." };

  const requestId = str(formData, "requestId");
  const kind = str(formData, "kind") as RequestExceptionKind;
  const reason = str(formData, "reason");
  const evidencePhotoDataUrl = str(formData, "evidencePhotoDataUrl") || null;
  if (!(REQUEST_EXCEPTION_KINDS as readonly string[]).includes(kind)) return { ok: false, error: "Please choose a reason." };
  if (!reason) return { ok: false, error: "Please describe what happened." };

  const req = await getRequestById(requestId);
  if (!req || req.fulfillmentMode !== "pickup_delivery") return { ok: false, error: "Request not found." };

  const isAssignedRider = user.role === "rider" && !!user.riderId && (req.pickupRiderId === user.riderId || req.deliveryRiderId === user.riderId);
  const isStaff = canManagePickupDelivery(user);
  if (!isAssignedRider && !isStaff) return { ok: false, error: "You don't have access to report an issue on this job." };

  await query(
    "insert into request_exceptions (request_id, kind, reason, evidence_photo_data_url, reported_by, reported_by_role) values ($1,$2,$3,$4,$5,$6)",
    [requestId, kind, reason, evidencePhotoDataUrl, user.name, user.role]
  );
  await logActivity("home_service_request", requestId, `${REQUEST_EXCEPTION_LABELS[kind]} — reported by ${user.name}: ${reason}`, user.name);

  if (kind === "reschedule") {
    const newPreferredDatetime = str(formData, "newPreferredDatetime");
    if (newPreferredDatetime) {
      await query("update home_service_requests set preferred_datetime=$1 where id=$2", [newPreferredDatetime, requestId]);
    }
  }

  if (kind === "cancel") {
    const lookups = await getLookups();
    const cancelledStatus = lookups.find((l) => l.kind === "request_status" && l.label === "Cancelled");
    if (cancelledStatus) {
      const statusHistory = [...req.statusHistory, { statusId: cancelledStatus.id, at: new Date().toISOString() }];
      // Cancelling auto-trashes the request, same convention as
      // changeRequestStatus/technicianUpdateStatus.
      await query("update home_service_requests set status_id=$1, status_history=$2, deleted_at=now() where id=$3", [
        cancelledStatus.id,
        JSON.stringify(statusHistory),
        requestId,
      ]);
    }
    if (req.email && emailConfigured()) {
      try {
        await sendCancellationEmail(req.email, { customerName: req.customerName, reference: req.reference, reason });
      } catch {
        // Best-effort — never blocks the cancellation itself.
      }
    }
  }

  await notifyAdmins(
    "request_in_progress",
    requestId,
    `${REQUEST_EXCEPTION_LABELS[kind]} on ${req.reference} (${req.customerName}) — reported by ${user.name}.`
  );

  revalidatePath("/rider");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath(`/admin/requests/${requestId}`);
  return { ok: true };
}

// Admin clears an exception off the open-issues list once it's been dealt
// with — the underlying request itself is untouched (an exception is a
// record of what happened, not a status the request is "in").
export async function resolveRequestException(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManagePickupDelivery(user)) return;
  const exceptionId = str(formData, "exceptionId");
  const resolved = await queryOne<{ request_id: string; kind: string }>(
    "update request_exceptions set resolved_at=now(), resolved_by=$1 where id=$2 and resolved_at is null returning request_id, kind",
    [user?.name ?? "Admin", exceptionId]
  );
  if (resolved) {
    await logActivity(
      "home_service_request",
      resolved.request_id,
      `${user?.name ?? "Admin"} resolved a "${resolved.kind}" exception`,
      user?.name ?? "Admin"
    );
  }
  revalidatePath("/admin/pickup-delivery");
}

// ---------- Device Brands / Models ----------

export async function createDeviceBrand(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const label = str(formData, "label");
  if (!label) return;
  const lookups = await getLookups();
  const order = lookups.filter((l) => l.kind === "device_brand").length;
  const created = await queryOne<{ id: string }>("insert into lookups (kind, label, order_num) values ('device_brand',$1,$2) returning id", [
    label,
    order,
  ]);
  await logActivity("catalog", created!.id, `${actor.name} added device brand "${label}"`, actor.name);
  revalidatePath("/admin/device-catalog");
}

export async function deleteLookup(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const itemId = str(formData, "id");
  const item = (await getLookups()).find((l) => l.id === itemId);
  let deactivated = false;
  try {
    await query("delete from lookups where id=$1", [itemId]);
  } catch (e) {
    // Still referenced elsewhere (e.g. a status/service type used by existing
    // leads or requests) — deactivate instead of losing that history.
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code === "23503") {
      await query("update lookups set active=false where id=$1", [itemId]);
      deactivated = true;
    } else {
      throw e;
    }
  }
  await logActivity(
    "catalog",
    itemId,
    `${actor.name} ${deactivated ? "deactivated (still in use)" : "deleted"} ${item?.kind ?? "lookup"} "${item?.label ?? itemId}"`,
    actor.name
  );
  revalidatePath("/admin/device-catalog");
  revalidatePath("/admin/service-types");
  revalidatePath("/admin/statuses");
  revalidatePath("/admin/pos");
}

export async function updateLookupLabel(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const itemId = str(formData, "id");
  const label = str(formData, "label");
  if (!label) return;
  const previous = (await getLookups()).find((l) => l.id === itemId);
  await query("update lookups set label=$1 where id=$2", [label, itemId]);
  await logActivity(
    "catalog",
    itemId,
    `${actor.name} renamed ${previous?.kind ?? "lookup"} "${previous?.label ?? itemId}" to "${label}"`,
    actor.name
  );
  revalidatePath("/admin/device-catalog");
  revalidatePath("/admin/service-types");
  revalidatePath("/admin/statuses");
}

export async function createDeviceModel(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageRepairPricing(user)) return;
  const name = str(formData, "name");
  const brandId = str(formData, "brandId");
  if (!name || !brandId) return;
  const count = await queryOne<{ n: number }>("select count(*)::int as n from device_models where brand_id=$1", [brandId]);
  const created = await queryOne<{ id: string }>("insert into device_models (brand_id, name, order_num) values ($1,$2,$3) returning id", [
    brandId,
    name,
    count?.n ?? 0,
  ]);
  await logActivity("catalog", created!.id, `${user!.name} added device model "${name}"`, user!.name);
  revalidatePath("/admin/device-catalog");
  revalidatePath("/admin/service-prices");
}

export async function deleteDeviceModel(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const modelId = str(formData, "id");
  const model = (await getDeviceModels()).find((m) => m.id === modelId);
  let deactivated = false;
  try {
    await query("delete from device_models where id=$1", [modelId]);
  } catch (e) {
    const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
    if (code === "23503") {
      await query("update device_models set active=false where id=$1", [modelId]);
      deactivated = true;
    } else {
      throw e;
    }
  }
  await logActivity(
    "catalog",
    modelId,
    `${actor.name} ${deactivated ? "deactivated (still in use)" : "deleted"} device model "${model?.name ?? modelId}"`,
    actor.name
  );
  revalidatePath("/admin/device-catalog");
}

// ---------- Repair Pricing (drives the automatic Home Service quotation) ----------

// One field per (device model x price cell) on the Repair Pricing page —
// named "price_<field>_<deviceModelId>". A blank value clears that price
// (deletes the row); anything else upserts it. Submitted as one bulk save
// rather than a save-per-cell, since the page can have ~150+ price cells.
const PRICE_CELLS = [
  { category: "battery", quality: "", field: "battery" },
  { category: "backhousing", quality: "", field: "backhousing" },
  { category: "back_glass", quality: "", field: "back_glass" },
  { category: "back_camera", quality: "", field: "back_camera" },
  { category: "front_camera", quality: "", field: "front_camera" },
  { category: "camera_lens", quality: "", field: "camera_lens" },
  { category: "reglass", quality: "", field: "reglass" },
  { category: "charging_port", quality: "", field: "charging_port" },
  { category: "screen", quality: "high_quality", field: "screen_hq" },
  { category: "screen", quality: "original", field: "screen_orig" },
] as const;

export async function saveServicePrices(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageRepairPricing(user)) return;

  const [models, existing] = await Promise.all([getDeviceModels(), getServicePrices()]);
  const existingKey = (category: string, deviceModelId: string, quality: string) => `${category}|${deviceModelId}|${quality}`;
  const existingByKey = new Map(existing.map((p) => [existingKey(p.category, p.deviceModelId, p.quality), p.price]));

  // One summary log entry for the whole bulk save (this page can have
  // 150+ price cells) rather than one per cell, counting only cells whose
  // price actually changed — a save that touches nothing meaningful stays
  // silent.
  let changedCount = 0;
  for (const m of models) {
    for (const cell of PRICE_CELLS) {
      const raw = str(formData, `price_${cell.field}_${m.id}`);
      const key = existingKey(cell.category, m.id, cell.quality);
      if (!raw) {
        if (existingByKey.has(key)) {
          await query("delete from service_prices where category=$1 and device_model_id=$2 and quality=$3", [cell.category, m.id, cell.quality]);
          changedCount++;
        }
        continue;
      }
      const price = Math.max(0, Number(raw) || 0);
      if (existingByKey.get(key) !== price) changedCount++;
      await query(
        `insert into service_prices (category, device_model_id, quality, price, updated_at) values ($1,$2,$3,$4,now())
         on conflict (category, device_model_id, quality) do update set price=$4, updated_at=now()`,
        [cell.category, m.id, cell.quality, price]
      );
    }
  }
  if (changedCount > 0) {
    // entity_id is a uuid column — there's no single row this bulk save maps
    // to, so a fixed nil UUID stands in for "Repair Pricing" as a whole.
    // (A literal non-UUID string here throws at insert time, since Postgres
    // validates the column type.)
    await logActivity(
      "catalog",
      "00000000-0000-0000-0000-000000000000",
      `${user!.name} updated Repair Pricing (${changedCount} price${changedCount === 1 ? "" : "s"} changed)`,
      user!.name
    );
  }
  revalidatePath("/admin/service-prices");
}

// ---------- Generic lookups (service types, customer sources, statuses) ----------

export async function createLookup(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const kind = str(formData, "kind") as LookupKind;
  const label = str(formData, "label");
  if (!label || !kind) return;
  const lookups = await getLookups();
  const order = lookups.filter((l) => l.kind === kind).length;
  const created = await queryOne<{ id: string }>("insert into lookups (kind, label, order_num) values ($1,$2,$3) returning id", [
    kind,
    label,
    order,
  ]);
  await logActivity("catalog", created!.id, `${actor.name} added ${kind} "${label}"`, actor.name);
  revalidatePath("/admin/service-types");
  revalidatePath("/admin/statuses");
}

export async function reorderLookup(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  if (!(await requireRole("owner_admin"))) return;
  const itemId = str(formData, "id");
  const direction = str(formData, "direction");
  const lookups = await getLookups();
  const item = lookups.find((l) => l.id === itemId);
  if (!item) return;
  const siblings = lookups.filter((l) => l.kind === item.kind).sort((a, b) => a.order - b.order);
  const idx = siblings.findIndex((s) => s.id === item.id);
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= siblings.length) return;
  const other = siblings[swapIdx];
  await query("update lookups set order_num=$1 where id=$2", [other.order, item.id]);
  await query("update lookups set order_num=$1 where id=$2", [item.order, other.id]);
  revalidatePath("/admin/statuses");
}

// ---------- Site Content (public landing page) ----------

export async function updateSiteContent(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  await query(
    `update site_content set
      hero_kicker = coalesce(nullif($1,''), hero_kicker),
      hero_headline_prefix = $2,
      hero_headline_highlight = $3,
      hero_headline_suffix = $4,
      hero_subtext = $5,
      primary_cta_label = coalesce(nullif($6,''), primary_cta_label),
      secondary_cta_label = coalesce(nullif($7,''), secondary_cta_label),
      cta_banner_title = $8,
      cta_banner_subtitle = $9,
      cta_banner_button_label = coalesce(nullif($10,''), cta_banner_button_label),
      facebook_url = $11
     where id = 1`,
    [
      str(formData, "heroKicker"),
      str(formData, "heroHeadlinePrefix"),
      str(formData, "heroHeadlineHighlight"),
      str(formData, "heroHeadlineSuffix"),
      str(formData, "heroSubtext"),
      str(formData, "primaryCtaLabel"),
      str(formData, "secondaryCtaLabel"),
      str(formData, "ctaBannerTitle"),
      str(formData, "ctaBannerSubtitle"),
      str(formData, "ctaBannerButtonLabel"),
      str(formData, "facebookUrl"),
    ]
  );
  await logActivity("site_content", "1", `${actor.name} updated the public landing page content`, actor.name);
  // facebookUrl backs a button in the (site) layout, shown on every public
  // page, not just "/" — revalidate the whole public route group so a
  // changed link takes effect everywhere immediately.
  revalidatePath("/", "layout");
  revalidatePath("/admin/site-content");
}

// ---------- Request Form Content (public home service form) ----------

export async function updateRequestFormContent(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  await query(
    `update request_form_content set
      page_kicker = coalesce(nullif($1,''), page_kicker),
      page_title = coalesce(nullif($2,''), page_title),
      page_subtitle = $3,
      submit_button_label = coalesce(nullif($4,''), submit_button_label),
      success_title = coalesce(nullif($5,''), success_title),
      success_body = $6,
      near_area_enabled = $7,
      far_area_enabled = $8,
      far_area_contact_number = $9
     where id = 1`,
    [
      str(formData, "pageKicker"),
      str(formData, "pageTitle"),
      str(formData, "pageSubtitle"),
      str(formData, "submitButtonLabel"),
      str(formData, "successTitle"),
      str(formData, "successBody"),
      formData.get("nearAreaEnabled") === "on",
      formData.get("farAreaEnabled") === "on",
      str(formData, "farAreaContactNumber"),
    ]
  );
  await logActivity("site_content", "request_form", `${actor.name} updated the public request form content`, actor.name);
  revalidatePath("/request");
  revalidatePath("/admin/request-form");
}

// ---------- Custom Form Fields (public home service form) ----------

function slugify(label: string) {
  return (
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || `field_${Date.now()}`
  );
}

export async function createCustomField(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const label = str(formData, "label");
  const type = str(formData, "type") as CustomFieldType;
  if (!label || !type) return;
  const key = slugify(label);
  const options = str(formData, "options").split(",").map((o) => o.trim()).filter(Boolean);
  const fields = await getCustomFormFields();
  const created = await queryOne<{ id: string }>(
    "insert into custom_form_fields (key, system_key, label, placeholder, type, required, options, order_num) values ($1,null,$2,$3,$4,$5,$6,$7) returning id",
    [key, label, str(formData, "placeholder"), type, formData.has("required"), type === "select" ? options : [], fields.length]
  );
  await logActivity("catalog", created!.id, `${actor.name} added request form field "${label}"`, actor.name);
  revalidatePath("/request");
  revalidatePath("/admin/request-form");
}

// Type is editable for every field, built-in or custom — see CustomFieldType
// in types.ts for how the handful of catalog-backed built-ins (device
// brand/model, service type) and photo behave when switched away from
// their natural type.
export async function updateCustomField(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const fieldId = str(formData, "id");
  const label = str(formData, "label");
  const type = str(formData, "type") as CustomFieldType;
  if (!label || !type) return;
  const options = str(formData, "options").split(",").map((o) => o.trim()).filter(Boolean);
  await query("update custom_form_fields set label=$1, placeholder=$2, required=$3, type=$4, options=$5 where id=$6", [
    label,
    str(formData, "placeholder"),
    formData.has("required"),
    type,
    type === "select" ? options : [],
    fieldId,
  ]);
  await logActivity("catalog", fieldId, `${actor.name} updated request form field "${label}"`, actor.name);
  revalidatePath("/request");
  revalidatePath("/admin/request-form");
}

// Fields are switched off rather than hard-deleted — even built-in ones —
// so historical requests that captured them stay intelligible. This is
// what "delete a field" means functionally: it disappears from the public
// form and stops being enforced.
export async function toggleCustomFieldActive(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  const actor = await requireRole("owner_admin");
  if (!actor) return;
  const fieldId = str(formData, "id");
  const updated = await queryOne<{ label: string; active: boolean }>(
    "update custom_form_fields set active = not active where id=$1 returning label, active",
    [fieldId]
  );
  if (updated) {
    await logActivity(
      "catalog",
      fieldId,
      `${actor.name} ${updated.active ? "enabled" : "disabled"} request form field "${updated.label}"`,
      actor.name
    );
  }
  revalidatePath("/request");
  revalidatePath("/admin/request-form");
}

export async function reorderCustomField(formData: FormData) {
  // Owner-only, same as the admin page that renders this form.
  if (!(await requireRole("owner_admin"))) return;
  const fieldId = str(formData, "id");
  const direction = str(formData, "direction");
  const fields = await getCustomFormFields();
  const sorted = [...fields].sort((a, b) => a.order - b.order);
  const idx = sorted.findIndex((f) => f.id === fieldId);
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (idx < 0 || swapIdx < 0 || swapIdx >= sorted.length) return;
  await query("update custom_form_fields set order_num=$1 where id=$2", [sorted[swapIdx].order, sorted[idx].id]);
  await query("update custom_form_fields set order_num=$1 where id=$2", [sorted[idx].order, sorted[swapIdx].id]);
  revalidatePath("/admin/request-form");
}

// ---------- Point of Sale (simple repair-record log) ----------

export type CreateRepairRecordResult = { ok: true; recordId: string; reference: string } | { ok: false; error: string };

// Creates a repair record together with its Pre-Repair checklist in one
// atomic submission — nothing is saved unless the pre-repair checklist is
// fully filled out (all items, both signatures). The record is then left
// in "pending" status (derived: no post-repair checklist yet, not
// cancelled) until someone completes the post-repair checklist from
// /admin/pos/[id]/checklist — which may happen right away or "at a later
// time," per the shop's request to be able to save a ticket mid-job and
// come back to close it.
export async function createRepairRecordDraft(
  _prev: CreateRepairRecordResult | undefined,
  formData: FormData
): Promise<CreateRepairRecordResult> {
  const user = await getCurrentUser();
  if (!user || (user.role !== "owner_admin" && user.role !== "branch_admin")) {
    return { ok: false, error: "You must be signed in as an admin." };
  }

  const customerName = str(formData, "customerName");
  if (!customerName) return { ok: false, error: "Customer name is required." };
  const branchId = str(formData, "branchId");
  if (!branchId) return { ok: false, error: "Branch is required." };
  const contactNumber = str(formData, "contactNumber");
  const email = str(formData, "email");
  const deviceModel = str(formData, "deviceModel");
  const technicianName = str(formData, "technicianName");

  const preItems: ChecklistItem[] = CHECKLIST_TEMPLATE.map((t) => {
    const result = str(formData, `pre_result_${t.key}`) as ChecklistResult;
    return { ...t, result: result === "pass" || result === "fail" || result === "na" ? result : null, notes: str(formData, `pre_notes_${t.key}`) };
  });
  if (preItems.some((i) => !i.result)) return { ok: false, error: "Please mark every Pre-Repair checklist item as Pass, Fail, or N/A." };
  const preCustomerSignature = str(formData, "preCustomerSignature");
  if (!preCustomerSignature.startsWith("data:image/")) return { ok: false, error: "Pre-repair customer signature is required." };
  const preTechnicianSignature = str(formData, "preTechnicianSignature");
  if (!preTechnicianSignature.startsWith("data:image/")) return { ok: false, error: "Pre-repair technician signature is required." };

  // Every repair record links to a CRM customer — matched by phone, then
  // email, and created if neither matches — so nothing falls through
  // without showing up in that customer's CRM history.
  const customers = await getCustomers();
  const normalizedPhone = contactNumber.replace(/[\s-]/g, "");
  const existing =
    (normalizedPhone && customers.find((c) => c.phone.replace(/[\s-]/g, "") === normalizedPhone)) ||
    (email && customers.find((c) => c.email.toLowerCase() === email.toLowerCase())) ||
    null;

  let customerId: string;
  if (existing) {
    customerId = existing.id;
  } else {
    const created = await queryOne<{ id: string }>(
      "insert into customers (name, phone, email, source) values ($1,$2,$3,'Walk-in') returning id",
      [customerName, contactNumber, email]
    );
    customerId = created!.id;
    await logActivity("customer", customerId, "Customer created from a repair record", user.name);
  }

  const cost = Math.max(0, Number(str(formData, "cost")) || 0);
  const partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);
  const laborCost = Math.max(0, Number(str(formData, "laborCost")) || 0);
  const otherExpenses = Math.max(0, Number(str(formData, "otherExpenses")) || 0);
  const serviceDate = str(formData, "serviceDate") || todayDateStr();

  // The reference number is the highest already-used number for this year,
  // plus one — not a row count, since deleteRepairRecord() can permanently
  // remove a row from the middle of the sequence and leave a row count that
  // undercounts references still in use (which a count-based number would
  // collide with on every attempt, not just a concurrent one). Retry with a
  // freshly computed reference on a unique-constraint collision to also
  // cover two submissions landing on the same number at the same time.
  const year = new Date().getFullYear();
  let reference = "";
  let record: { id: string } | null = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const max = await queryOne<{ n: number }>(
      "select coalesce(max(split_part(reference, '-', 3)::int), 0)::int as n from repair_records where reference like $1",
      [`REPAIR-${year}-%`]
    );
    reference = `REPAIR-${year}-${String((max?.n ?? 0) + 1).padStart(4, "0")}`;
    try {
      record = await queryOne<{ id: string }>(
        `insert into repair_records
           (reference, branch_id, customer_id, customer_name, contact_number, email, device_model, reported_problem, service_performed, parts_used, cost, parts_cost, labor_cost, other_expenses, technician_name, service_date, notes, logged_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) returning id`,
        [
          reference,
          branchId,
          customerId,
          customerName,
          contactNumber,
          email,
          deviceModel,
          str(formData, "reportedProblem"),
          str(formData, "servicePerformed"),
          str(formData, "partsUsed"),
          cost,
          partsCost,
          laborCost,
          otherExpenses,
          technicianName,
          serviceDate,
          str(formData, "notes"),
          user.name,
        ]
      );
      break;
    } catch (e) {
      const code = e && typeof e === "object" && "code" in e ? (e as { code: string }).code : "";
      if (code === "23505" && attempt < 5) continue;
      throw e;
    }
  }
  const recordId = record!.id;

  const preCount = await queryOne<{ n: number }>("select count(*)::int as n from service_agreements where phase='pre_repair'");
  const preReference = `PRC-${new Date().getFullYear()}-${String((preCount?.n ?? 0) + 1).padStart(4, "0")}`;
  await query(
    `insert into service_agreements (repair_record_id, phase, reference, customer_name, device_label, technician_name, items, summary_notes, customer_signature_data_url, technician_signature_data_url)
     values ($1,'pre_repair',$2,$3,$4,$5,$6,$7,$8,$9)`,
    [recordId, preReference, customerName, deviceModel || "Device", technicianName, JSON.stringify(preItems), str(formData, "preSummaryNotes"), preCustomerSignature, preTechnicianSignature]
  );

  await logActivity(
    "customer",
    customerId,
    `Repair ${reference} opened with Pre-Repair checklist (${preReference}) by ${user.name} — pending post-repair checklist (declared cost ₱${cost.toLocaleString()})`,
    user.name
  );

  revalidatePath("/admin/pos");
  revalidatePath("/admin");
  return { ok: true, recordId, reference };
}

// Marks a repair record cancelled — e.g. the repair turned out to be
// unsuccessful and the device couldn't be fixed. The record and its
// checklists stay for history, just flagged and excluded from revenue
// totals; nothing is deleted.
export async function cancelRepairRecord(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || (user.role !== "owner_admin" && user.role !== "branch_admin")) return;

  const recordId = str(formData, "id");
  const reason = str(formData, "reason");
  const record = await getRepairRecordById(recordId);
  if (!record || record.cancelled) return;

  await query("update repair_records set cancelled=true, cancellation_reason=$1, cancelled_at=now() where id=$2", [reason, recordId]);

  let emailNote = "";
  if (record.email) {
    try {
      await sendCancellationEmail(record.email, { customerName: record.customerName, reference: record.reference, reason });
      emailNote = ` — cancellation email sent to ${record.email}`;
    } catch (err) {
      emailNote = ` — cancellation email failed to send to ${record.email} (${err instanceof Error ? err.message : "unknown error"})`;
    }
  }

  if (record.customerId) {
    await logActivity(
      "customer",
      record.customerId,
      `Repair ${record.reference} cancelled by ${user.name}${reason ? ` — ${reason}` : ""}${emailNote}`,
      user.name
    );
  }

  revalidatePath("/admin/pos");
  revalidatePath(`/admin/pos/${recordId}`);
  revalidatePath("/admin");
}

// Staff-triggered: generates a PayMongo checkout (QR Ph or GrabPay) for this record's
// Cost, for a customer who'd rather pay online than in person. Unlike the
// public-facing startIcloudCheck/startHomeServiceDownpayment, this never
// redirects the caller (an admin, not the paying customer) — it just saves
// the checkout URL so the detail page can show it for staff to display or
// share. Re-generating while a session is already pending creates a fresh
// one (e.g. if the customer's QR expired), always priced off the record's
// current cost at the moment of generation.
export async function startRepairRecordQrPayment(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || (user.role !== "owner_admin" && user.role !== "branch_admin")) return;

  const recordId = str(formData, "id");
  const record = await getRepairRecordById(recordId);
  if (!record || record.cancelled || record.qrPaymentStatus === "paid") return;
  if (!record.cost || !paymongoConfigured()) return;

  let session: Awaited<ReturnType<typeof createPaymongoCheckoutSession>>;
  try {
    session = await createPaymongoCheckoutSession({
      metadata: { kind: "repair_record_payment", repairRecordId: recordId },
      amountPesos: record.cost,
      description: `Repair payment — ${record.reference}`,
      lineItemName: "Repair Payment",
      paymentMethodTypes: ["qrph", "gcash", "grab_pay", "paymaya", "shopee_pay", "card"],
      // Not used to drive any UI state (this page always re-derives status
      // from the DB, with a fallback re-verification against PayMongo
      // directly) — just needs to be a valid URL for PayMongo's checkout.
      successUrl: `${SITE_URL}/admin/pos/${recordId}`,
      cancelUrl: `${SITE_URL}/admin/pos/${recordId}`,
    });
  } catch {
    return;
  }

  await markRepairRecordQrPaymentPending(recordId, session.id, session.checkoutUrl, record.cost);
  revalidatePath(`/admin/pos/${recordId}`);
}


// Moves a repair record to Trash — unlike cancelling (which keeps the
// record for history, just excluded from revenue), this hides it from the
// normal POS list entirely, but it can still be restored from Trash. Only
// permanentlyDeleteRepairRecord actually erases it. Owner-only: a branch
// admin can cancel a mistaken entry, but only the owner can trash it
// outright.
export async function deleteRepairRecord(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const recordId = str(formData, "id");
  const record = await getRepairRecordById(recordId);
  await query("update repair_records set deleted_at=now() where id=$1", [recordId]);
  await logActivity("repair_record", recordId, `${actor.name} moved POS ticket ${record?.reference ?? recordId} to Trash`, actor.name);
  revalidatePath("/admin/pos");
  revalidatePath("/admin/sales");
  revalidatePath("/admin/sales/daily");
  revalidatePath("/admin/sales/technicians");
  revalidatePath("/admin/trash");
  revalidatePath("/admin");
}

export async function restoreRepairRecord(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const recordId = str(formData, "id");
  const record = await getRepairRecordById(recordId);
  await query("update repair_records set deleted_at=null where id=$1", [recordId]);
  await logActivity("repair_record", recordId, `${actor.name} restored POS ticket ${record?.reference ?? recordId} from Trash`, actor.name);
  revalidatePath("/admin/pos");
  revalidatePath("/admin/sales");
  revalidatePath("/admin/sales/daily");
  revalidatePath("/admin/sales/technicians");
  revalidatePath("/admin/trash");
  revalidatePath("/admin");
}

// Actually erases a trashed repair record — its checklists
// (service_agreements.repair_record_id cascades). Only reachable from
// Trash, so a record always passes through the reversible trash step first.
export async function permanentlyDeleteRepairRecord(formData: FormData) {
  const actor = await requireRole("owner_admin");
  if (!actor) return;

  const recordId = str(formData, "id");
  const record = await getRepairRecordById(recordId);
  await query("delete from repair_records where id=$1 and deleted_at is not null", [recordId]);
  await logActivity("repair_record", recordId, `${actor.name} permanently deleted POS ticket ${record?.reference ?? recordId}`, actor.name);
  revalidatePath("/admin/trash");
}

// Lets a ticket's customer/repair details be filled in or corrected — while
// pending (e.g. a phone number that wasn't captured at intake) or after
// it's been marked Completed (e.g. a typo noticed later). Only locked once
// the ticket is cancelled, a closed/void state. Note this only updates the
// repair_records fields, not the signed checklists — if a corrected detail
// should reach the customer, resend the receipt separately.
export async function updateRepairRecordDetails(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || (user.role !== "owner_admin" && user.role !== "branch_admin")) return;

  const recordId = str(formData, "id");
  const record = await getRepairRecordById(recordId);
  if (!record) return;
  const agreements = await getServiceAgreements();
  // Editable while pending or after completion (to fix incorrect/missing
  // info) — only locked once cancelled, which is a closed/void state.
  if (getRepairRecordStatus(record, agreements) === "cancelled") return;

  const customerName = str(formData, "customerName");
  if (!customerName) return;
  const branchId = str(formData, "branchId") || null;
  const contactNumber = str(formData, "contactNumber");
  const email = str(formData, "email");
  const deviceModel = str(formData, "deviceModel");
  const reportedProblem = str(formData, "reportedProblem");
  const servicePerformed = str(formData, "servicePerformed");
  const partsUsed = str(formData, "partsUsed");
  const cost = Math.max(0, Number(str(formData, "cost")) || 0);
  const partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);
  const laborCost = Math.max(0, Number(str(formData, "laborCost")) || 0);
  const otherExpenses = Math.max(0, Number(str(formData, "otherExpenses")) || 0);
  const technicianName = str(formData, "technicianName");
  const serviceDate = str(formData, "serviceDate") || record.serviceDate;
  const notes = str(formData, "notes");

  await query(
    `update repair_records set
       branch_id=$1, customer_name=$2, contact_number=$3, email=$4, device_model=$5, reported_problem=$6,
       service_performed=$7, parts_used=$8, cost=$9, parts_cost=$10, labor_cost=$11, other_expenses=$12, technician_name=$13, service_date=$14, notes=$15
     where id=$16`,
    [branchId, customerName, contactNumber, email, deviceModel, reportedProblem, servicePerformed, partsUsed, cost, partsCost, laborCost, otherExpenses, technicianName, serviceDate, notes, recordId]
  );

  if (record.customerId) {
    await query("update customers set name=$1, phone=$2, email=$3 where id=$4", [customerName, contactNumber, email, record.customerId]);
    await logActivity("customer", record.customerId, `Repair ${record.reference} details updated by ${user.name}`, user.name);
  }

  revalidatePath("/admin/pos");
  revalidatePath(`/admin/pos/${recordId}`);
  revalidatePath(`/admin/pos/${recordId}/checklist`);
  revalidatePath("/admin/crm");
}

// ---------- Home Service Request: SMS OTP Verification ----------
// Anti-spam gate — a customer must prove they control the phone number
// they typed before the Home Service Request form can be submitted at
// all. One row per phone in otp_codes; a fresh send overwrites whatever
// was there before rather than accumulating history. Semaphore generates
// the actual code (its OTP-dedicated route) and hands it back in the send
// response — this just hashes and stores whatever it returns.

const OTP_TTL_MS = 10 * 60_000;
const OTP_RESEND_COOLDOWN_MS = 60_000;
const OTP_MAX_ATTEMPTS = 5;

export type SendOtpResult = { ok: true } | { ok: false; error: string };

export async function sendHomeServiceOtp(phoneInput: string): Promise<SendOtpResult> {
  if (!isValidPhone(phoneInput)) return { ok: false, error: "Enter a valid PH mobile number first, e.g. 0917 123 4567." };
  if (!smsConfigured()) return { ok: false, error: "SMS verification is temporarily unavailable — please try again later." };
  const phone = normalizePhone(phoneInput);

  const existing = await queryOne<{ created_at: Date }>("select created_at from otp_codes where phone=$1", [phone]);
  if (existing && Date.now() - new Date(existing.created_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
    return { ok: false, error: "Please wait a moment before requesting another code." };
  }

  let code: string;
  try {
    code = await sendOtpSms(phone);
  } catch {
    return { ok: false, error: "Couldn't send the verification SMS — please try again in a moment." };
  }
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();

  await query(
    `insert into otp_codes (phone, code_hash, attempts, verified, expires_at, created_at)
     values ($1,$2,0,false,$3,now())
     on conflict (phone) do update set code_hash=$2, attempts=0, verified=false, expires_at=$3, created_at=now()`,
    [phone, codeHash, expiresAt]
  );
  return { ok: true };
}

export type VerifyOtpResult = { ok: true } | { ok: false; error: string };

export async function verifyHomeServiceOtp(phoneInput: string, codeInput: string): Promise<VerifyOtpResult> {
  const phone = normalizePhone(phoneInput);
  const code = codeInput.trim();
  const row = await queryOne<{ code_hash: string; attempts: number; expires_at: Date; verified: boolean }>(
    "select code_hash, attempts, expires_at, verified from otp_codes where phone=$1",
    [phone]
  );
  if (!row) return { ok: false, error: "Send a verification code first." };
  if (row.verified) return { ok: true };
  if (new Date(row.expires_at).getTime() < Date.now()) return { ok: false, error: "That code expired — request a new one." };
  if (row.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, error: "Too many incorrect attempts — request a new code." };

  const match = code.length > 0 && (await bcrypt.compare(code, row.code_hash));
  if (!match) {
    await query("update otp_codes set attempts = attempts + 1 where phone=$1", [phone]);
    return { ok: false, error: "Incorrect code. Please try again." };
  }
  await query("update otp_codes set verified=true where phone=$1", [phone]);
  return { ok: true };
}

// ---------- Public Home Service Request ----------

// Shown directly on the submission success screen (HomeServiceForm.tsx) so
// the customer can decide whether to confirm without needing to open an
// email at all — computed for every booking, not just ones with an email.
export type QuotationSummary = {
  devices: { reference: string; deviceLabel: string; serviceType: string; repairCost: number | null }[];
  serviceFee: number | null;
  total: number | null; // only set once every device's repairCost is known — same rule as the quotation email/PDF
};

export type SubmitResult =
  | {
      ok: true;
      references: string[];
      downpaymentRequired: boolean;
      downpaymentAmount: number | null;
      confirmationUrl: string | null;
      confirmationToken: string | null;
      needsConfirmation: boolean;
      quotation: QuotationSummary;
    }
  | { ok: false; error: string };

// System fields carry fixed input names (independent of the admin's chosen
// display order) so this reads the same regardless of how fields are
// arranged — only whether each one is active/required, from the
// custom_form_fields table, changes what's enforced.
// Service types that need the customer to name the colour they want
// (the rear glass comes in device colours). "Back Housing (whole shell)" is
// the pre-migration-0087 label, kept so an un-migrated lookup still works.
const BACK_GLASS_LABELS = new Set(["Back Glass", "Back Housing (whole shell)", "Backglass (Whole Shell Including Glass)"]);

export async function submitHomeServiceRequest(_prev: SubmitResult | undefined, formData: FormData): Promise<SubmitResult> {
  // Which queue this lands in — set by which of the two duplicated forms the
  // customer came from (app/(site)/request/page.tsx), never guessed from
  // their address, so it always matches the option they actually clicked.
  const serviceArea = str(formData, "serviceArea");
  if (serviceArea !== "near" && serviceArea !== "far") {
    return { ok: false, error: "Please start your request from the Book a Home Service page so we know your service area." };
  }
  const branches = await getBranches();
  const queueBranch = branches.find((b) => b.homeServiceQueue === serviceArea);

  // The public form only ever renders "Pickup & Delivery" as selectable once
  // PICKUP_DELIVERY_PUBLIC_ENABLED is on (see HomeServiceForm.tsx's "Soon"
  // gate) — re-checked here too, so a hand-crafted submission can't get a
  // pickup_delivery row past a production site that still has it off. The
  // native app can be opened up on its own via PICKUP_DELIVERY_MOBILE_ENABLED:
  // its submit route stamps channel=mobile (app/api/mobile/home-service/submit).
  // The other exception is a logged-in admin: app/(site)/pickup-delivery/page.tsx
  // shows them the real form as a staff preview, so their submission has to
  // be accepted as pickup_delivery too.
  const requestedFulfillmentMode = str(formData, "fulfillmentMode");
  const fromMobileApp = str(formData, "channel") === "mobile";
  const staffAdmin = canManagePickupDelivery(await getCurrentUser());
  const pickupDeliveryAllowed = PICKUP_DELIVERY_PUBLIC_ENABLED || (fromMobileApp && PICKUP_DELIVERY_MOBILE_ENABLED) || staffAdmin;
  const fulfillmentMode: "on_site" | "pickup_delivery" =
    requestedFulfillmentMode === "pickup_delivery" && pickupDeliveryAllowed ? "pickup_delivery" : "on_site";
  // The web form can't submit a Pickup & Delivery booking without the
  // agreement checkbox (HomeServiceForm.tsx); re-checked here so a
  // hand-crafted submission can't skip it. The native app's own form
  // doesn't carry it yet, so it's not enforced on that channel.
  const pickupDeliveryAgreed = str(formData, "pickupDeliveryAgreed") === "1";
  if (fulfillmentMode === "pickup_delivery" && !fromMobileApp && !pickupDeliveryAgreed) {
    return { ok: false, error: "Please read and accept the Pickup & Delivery Agreement before submitting." };
  }
  // Staff preview = an admin testing Pickup & Delivery on a site where it's
  // still publicly off. Their test bookings skip SMS OTP and the PayMongo
  // fee (same effect as the PICKUP_DELIVERY_SKIP_* toggles, but keyed on
  // the admin session rather than an env var, so it works on Production
  // without ever being reachable by a visitor). Once the public gate is on,
  // admins book — and pay — like everyone else.
  const staffPreview = fulfillmentMode === "pickup_delivery" && !PICKUP_DELIVERY_PUBLIC_ENABLED && staffAdmin;

  // Don't take a paid Pickup & Delivery booking nobody can fulfill — the
  // public page already hides the form when this is true, this is just the
  // server-side backstop for a hand-crafted/stale submission.
  if (fulfillmentMode === "pickup_delivery") {
    const riders = await getRiders();
    if (!riders.some((r) => r.active && r.onDuty)) {
      return { ok: false, error: "No riders are available for Pickup & Delivery right now — please try again later, or book Home Service instead." };
    }
  }

  const name = str(formData, "name");
  const phone = str(formData, "phone");
  const street = str(formData, "street");
  const city = str(formData, "city");
  const province = str(formData, "province");
  const barangay = str(formData, "barangay");
  const preferredDatetime = str(formData, "preferredDatetime");
  const email = str(formData, "email");
  const landmark = str(formData, "landmark");
  const lat = str(formData, "lat") ? Number(str(formData, "lat")) : null;
  const lng = str(formData, "lng") ? Number(str(formData, "lng")) : null;
  // Distance-tiered Pickup & Delivery fee — the pin is required on the web
  // form so there's always a real distance; the native app's form may not
  // send one yet, in which case it gets the base tier rather than a block.
  const pdQuote = fulfillmentMode === "pickup_delivery" ? pickupDeliveryQuote({ lat, lng }, branches.filter((b) => b.active && b.address)) : null;
  // Coverage backstop — the web form only offers covered provinces/cities,
  // this catches a stale or hand-crafted submission (and an app build
  // whose picker hasn't picked up the coverage list yet).
  if (fulfillmentMode === "pickup_delivery" && !pickupDeliveryCovers(province, city)) {
    return {
      ok: false,
      error: `Pickup & Delivery is only available in ${PICKUP_DELIVERY_COVERAGE_LABEL}. Please choose an address there, or book Home Service instead.`,
    };
  }
  if (fulfillmentMode === "pickup_delivery" && !fromMobileApp && (lat === null || lng === null)) {
    return { ok: false, error: "Please pin your exact pickup location on the map so we can compute your Booking, Diagnostic & Delivery Fee." };
  }
  // …and the pin itself has to be inside the coverage area, not just the
  // dropdown address (the map search can land a pin anywhere).
  if (fulfillmentMode === "pickup_delivery" && lat !== null && lng !== null && !pointInPickupDeliveryCoverage(lat, lng)) {
    return {
      ok: false,
      error: `Your pinned location is outside our Pickup & Delivery area (${PICKUP_DELIVERY_COVERAGE_LABEL}). Please pin an address within it, or book Home Service instead.`,
    };
  }
  const pdFee = pdQuote?.fee ?? PICKUP_DELIVERY_FEE_MIN_PESOS;
  const vlogConsent = formData.has("vlogConsent");
  const vlogBlurPreference = vlogConsent ? str(formData, "vlogBlurPreference") : "";
  if (vlogConsent && vlogBlurPreference !== "blurred" && vlogBlurPreference !== "not_blurred") {
    return { ok: false, error: "Please choose whether your face should be blurred if we vlog this visit." };
  }

  const customFormFields = await getCustomFormFields();
  const systemFields = customFormFields.filter((f) => f.systemKey);
  const field = (key: string) => systemFields.find((f) => f.systemKey === key);
  const isActive = (key: string) => field(key)?.active ?? false;
  const isRequired = (key: string) => isActive(key) && (field(key)?.required ?? false);
  const label = (key: string) => field(key)?.label.replace(" (optional)", "") ?? key;

  if (isRequired("name") && !name) return { ok: false, error: `${label("name")} is required.` };
  if (isRequired("phone") && !phone) return { ok: false, error: `${label("phone")} is required.` };
  if (isActive("phone") && phone && !isValidPhone(phone)) {
    return { ok: false, error: "Please enter a valid PH mobile number, e.g. 0917 123 4567." };
  }
  if (isRequired("email") && !email) return { ok: false, error: `${label("email")} is required.` };
  // A misconfigured/missing Semaphore key must never be able to take the
  // public request form down — the gate only actually applies once SMS
  // sending is really available. Pickup & Delivery uses this same gate (per
  // the FINAL FLOW spec: SMS OTP verifies the initial booking only) — see
  // HomeServiceForm.tsx's matching client-side gate. TEMPORARY:
  // PICKUP_DELIVERY_SKIP_OTP bypasses it entirely for pickup_delivery — see
  // lib/config.ts.
  const pickupDeliverySkipOtp = (fulfillmentMode === "pickup_delivery" && PICKUP_DELIVERY_SKIP_OTP) || staffPreview;
  if (!pickupDeliverySkipOtp && OTP_GATE_ENABLED && smsConfigured() && isActive("phone") && phone) {
    const otpRow = await queryOne<{ verified: boolean }>("select verified from otp_codes where phone=$1", [normalizePhone(phone)]);
    if (!otpRow?.verified) return { ok: false, error: "Please verify your phone number before submitting." };
  }
  if (isRequired("street") && !street) return { ok: false, error: `${label("street")} is required.` };
  // Same admin toggle (Admin > Request Form Content > Street) governs
  // whether the map pin is required — it's rendered directly under Street
  // on the form as an alternative/companion way to give an exact location.
  if (isRequired("street") && (lat === null || lng === null)) {
    return { ok: false, error: "Please pin your exact location on the map." };
  }
  if (isRequired("city") && !city) return { ok: false, error: `${label("city")} is required.` };
  if (isRequired("province") && !province) return { ok: false, error: `${label("province")} is required.` };
  // Barangay isn't an admin-configurable field like the others — it only
  // exists as part of either queue's Province -> City -> Barangay cascading
  // picker, so it's simply required whenever that picker is shown.
  if (isActive("province") && isActive("city") && !barangay) {
    return { ok: false, error: "Barangay is required." };
  }
  if (isRequired("landmark") && !landmark) return { ok: false, error: `${label("landmark")} is required.` };
  if (isRequired("datetime") && !preferredDatetime) return { ok: false, error: `${label("datetime")} is required.` };
  // Pampanga/Laguna/Batangas only get a home service visit once a week —
  // mirrors the min/step="7" restriction on the client's date picker, but
  // enforced here too since that's only a UI hint, not a real constraint.
  // Pickup & Delivery: next day at the earliest (mirrors the form's min).
  if (fulfillmentMode === "pickup_delivery" && preferredDatetime && preferredDatetime.slice(0, 10) < pickupDeliveryMinDateStr()) {
    return { ok: false, error: "Pickup & Delivery can be booked for tomorrow at the earliest — please choose a later date." };
  }
  if (SUNDAY_ONLY_PROVINCES.has(province) && preferredDatetime && new Date(preferredDatetime).getUTCDay() !== 0) {
    return { ok: false, error: `${label("datetime")} must be a Sunday for ${province}.` };
  }

  const customFields: Record<string, string | boolean> = {};
  for (const f of customFormFields.filter((f) => f.active && !f.systemKey)) {
    if (f.type === "checkbox") {
      customFields[f.key] = formData.has(`custom_${f.key}`);
      if (f.required && !customFields[f.key]) {
        return { ok: false, error: `${f.label} is required.` };
      }
    } else {
      const value = str(formData, `custom_${f.key}`);
      if (f.required && !value) {
        return { ok: false, error: `${f.label} is required.` };
      }
      customFields[f.key] = value;
    }
  }

  const allLookups = await getLookups();
  const requestStatuses = allLookups.filter((l) => l.kind === "request_status").sort((a, b) => a.order - b.order);
  // Home Service Requests are no longer auto-assigned to a technician on
  // submission — every new request lands in the Unassigned queue for an
  // admin to triage and assign manually. Whenever an email was captured, it
  // first has to sit in "Pending Confirmation" until the customer clicks
  // the link in their quotation email (or the confirmation window lapses and
  // the void-unconfirmed-requests cron cancels it) — only then is it truly
  // "Pending" and ready to assign. No email means no way to send that link,
  // so it skips straight to Pending as before. Laguna/Batangas/Pampanga
  // (DOWNPAYMENT_PROVINCES) always need confirmation regardless of email,
  // since those bookings can't be confirmed until their QR Ph down payment
  // clears — the pay link is shown on the success screen either way (see
  // HomeServiceForm), not only emailed. Whether confirmation is needed at
  // all is the same for every device in this booking — only each device's
  // own confirmation_token (below) needs to be distinct.
  const pendingStatus = requestStatuses.find((s) => s.label === "Pending") ?? requestStatuses[0];
  const pendingConfirmationStatus = requestStatuses.find((s) => s.label === "Pending Confirmation");
  // Pickup & Delivery takes no payment and no confirmation step at booking:
  // once the customer passes the SMS OTP the booking is "Pending", ready for an
  // admin to assign a rider, and its whole distance-tiered fee is paid with the
  // repair cost on delivery. (Bookings made earlier with a QR Ph down payment
  // keep working through the confirm-booking flow.)
  const pickupDeliverySkipPayment = fulfillmentMode === "pickup_delivery";
  const requiresDownpayment = !pickupDeliverySkipPayment && DOWNPAYMENT_PROVINCES.has(province);
  const initialStatus =
    !pickupDeliverySkipPayment && (email || requiresDownpayment) && pendingConfirmationStatus ? pendingConfirmationStatus : pendingStatus;
  const needsConfirmation = initialStatus.id === pendingConfirmationStatus?.id;
  // Only actually enforceable when needsConfirmation held true above (i.e.
  // a "Pending Confirmation" status exists) — otherwise there's no gate to
  // attach a down payment requirement to at all.
  const downpaymentActive = requiresDownpayment && needsConfirmation;
  // Home Service keeps "down payment = visit fee"; Pickup & Delivery never
  // reaches here with downpaymentActive (see above).
  const downpaymentAmount = downpaymentActive ? serviceFeeAmount(province, city) : null;
  const cancelledStatus = requestStatuses.find((s) => s.label === "Cancelled");

  // A customer can book several devices in one submission (the "+ Add
  // Another Device" repeater in HomeServiceForm.tsx) — everything above is
  // shared once across the booking; everything below is read per device
  // index (0-based, deviceCount total) and becomes its own
  // home_service_requests row, so each still gets its own independent
  // assignment, status, checklist, pricing, and confirmation email exactly
  // like a single-device booking always has.
  const deviceCount = Math.max(1, parseInt(str(formData, "deviceCount"), 10) || 1);

  type DeviceInput = {
    validDeviceBrandId: string | null;
    validDeviceModelId: string | null;
    finalDeviceOther: string;
    validServiceTypeId: string | null;
    serviceTypeLabel: string;
    issueDescription: string;
    photoDataUrl: string | null;
    screenQuality: string;
    backHousingColor: string;
  };
  const devices: DeviceInput[] = [];

  for (let i = 0; i < deviceCount; i++) {
    const n = deviceCount > 1 ? ` (Device ${i + 1})` : "";
    const deviceBrandId = str(formData, `deviceBrandId_${i}`);
    const deviceModelId = str(formData, `deviceModelId_${i}`);
    const deviceOther = str(formData, `deviceOther_${i}`);
    const serviceTypeId = str(formData, `serviceTypeId_${i}`);
    const issueDescription = str(formData, `issueDescription_${i}`);
    const photoDataUrlRaw = str(formData, `photoDataUrl_${i}`);
    const photoDataUrl = photoDataUrlRaw.startsWith("data:image/") ? photoDataUrlRaw : null;
    const screenQuality = str(formData, `screenQuality_${i}`);
    const backHousingColor = str(formData, `backHousingColor_${i}`);

    if (isRequired("device_brand") && !deviceBrandId) return { ok: false, error: `${label("device_brand")} is required.${n}` };
    if (isRequired("device_model") && !deviceModelId && !deviceOther) return { ok: false, error: `${label("device_model")} is required.${n}` };
    if (isRequired("service_type") && !serviceTypeId) return { ok: false, error: `${label("service_type")} is required.${n}` };
    if (isRequired("issue") && !issueDescription) return { ok: false, error: `${label("issue")} is required.${n}` };
    if (isRequired("photo") && !photoDataUrl) return { ok: false, error: `${label("photo")} is required.${n}` };

    const selectedServiceType = allLookups.find((l) => l.id === serviceTypeId);
    // Backstop for the dropdown filter: these repair types aren't taken
    // through Pickup & Delivery (lib/homeServiceFees.ts).
    if (fulfillmentMode === "pickup_delivery" && selectedServiceType && EXCLUDED_FROM_PICKUP_DELIVERY.has(selectedServiceType.label)) {
      return { ok: false, error: `${selectedServiceType.label} isn't available through Pickup & Delivery — please book Home Service or visit a branch for it.${n}` };
    }
    if (selectedServiceType?.label === "Screen Repair" && screenQuality !== "original" && screenQuality !== "high_quality") {
      return { ok: false, error: `Please choose Original or High Quality for the screen repair.${n}` };
    }
    if (BACK_GLASS_LABELS.has(selectedServiceType?.label ?? "") && !backHousingColor) {
      return { ok: false, error: `Please specify the back housing color you want.${n}` };
    }

    // device_brand_id and service_type_id are foreign keys to the lookups
    // table, but Admin > Request Form lets either field's type be switched
    // away from "select" to a plain text input — a customer can then type
    // anything (e.g. "apple" lowercase, a typo, a brand we don't stock) into
    // what the DB expects to be a UUID. Fall back to storing that text where
    // it's actually usable instead of failing the whole submission.
    const validDeviceBrandId = UUID_RE.test(deviceBrandId) ? deviceBrandId : null;
    const validDeviceModelId = UUID_RE.test(deviceModelId) ? deviceModelId : null;
    const validServiceTypeId = UUID_RE.test(serviceTypeId) ? serviceTypeId : null;
    const finalDeviceOther = deviceBrandId && !validDeviceBrandId ? [deviceBrandId, deviceOther].filter(Boolean).join(" ") : deviceOther;

    // Guard against accidental double booking — a double-tapped Submit
    // button, or a customer resubmitting because they weren't sure the
    // first one went through — by blocking a second non-cancelled request
    // for the same phone, device, and preferred day instead of silently
    // creating a duplicate job. Skipped when no preferred date was
    // collected at all, since there's nothing to disambiguate by then.
    if (phone) {
      const duplicate = await queryOne<{ id: string }>(
        `select id from home_service_requests
         where phone = $1
           and device_brand_id is not distinct from $2
           and device_model_id is not distinct from $3
           and device_other = $4
           and status_id is distinct from $5
           and ($6::date is null or preferred_datetime::date = $6::date)
           and deleted_at is null
         limit 1`,
        [phone, validDeviceBrandId, validDeviceModelId, finalDeviceOther, cancelledStatus?.id ?? null, preferredDatetime || null]
      );
      if (duplicate) {
        return {
          ok: false,
          error: `You already have a request for this device on this date.${n} Please wait for us to process it, or contact us if you'd like to make changes.`,
        };
      }
    }

    devices.push({
      validDeviceBrandId,
      validDeviceModelId,
      finalDeviceOther,
      validServiceTypeId,
      serviceTypeLabel: selectedServiceType?.label ?? "",
      issueDescription,
      photoDataUrl,
      screenQuality: selectedServiceType?.label === "Screen Repair" ? screenQuality : "",
      backHousingColor: BACK_GLASS_LABELS.has(selectedServiceType?.label ?? "") ? backHousingColor : "",
    });
  }

  // Only dedupe/create a customer record when there's a name or phone to
  // identify one by — both fields can be switched off entirely. Shared
  // across every device in this booking, so it's created at most once here.
  const customers = await getCustomers();
  let customerId: string | null = phone
    ? customers.find((c) => c.phone.replace(/[\s-]/g, "") === phone.replace(/[\s-]/g, ""))?.id ?? null
    : null;

  if (!customerId && (name || phone)) {
    const created = await queryOne<{ id: string }>(
      "insert into customers (name, phone, email, street, province, landmark, source) values ($1,$2,$3,$4,$5,$6,'Home Service') returning id",
      [name, phone, email, street, province, landmark]
    );
    customerId = created!.id;
    await logActivity("customer", customerId, "Customer created from Home Service Request form", "System");
  }

  const now = new Date().toISOString();
  const year = new Date().getFullYear();

  // The reference number is the highest already-used number for this year,
  // plus one — not a row count, since deleting a request (canDeleteHomeServiceRequests)
  // can permanently remove a row from the middle of the sequence and leave a
  // row count that undercounts references still in use (which a
  // count-based number would collide with on every attempt, not just a
  // concurrent one — this is what actually broke the public form on
  // 2026-09-14). Recomputed fresh and retried on a unique-constraint
  // collision to also cover two submissions (or two devices in the same
  // submission) landing on the same number at the same time. Mirrors
  // createRepairRecordDraft's fix for the same bug on repair_records.
  // One confirmation token/expiry for the whole booking — every device's
  // row shares it, so the single combined quotation email's one "Confirm
  // My Booking" link confirms all of them together (see confirmBooking()).
  const confirmationToken = needsConfirmation ? crypto.randomUUID() : null;
  const confirmationExpiresAt = needsConfirmation
    ? new Date(Date.now() + BOOKING_CONFIRMATION_WINDOW_MINUTES * 60 * 1000).toISOString()
    : null;
  // Every device's row shares this too, always (not just multi-device
  // bookings) — it's how reassignRequest() knows which other rows to
  // cascade a technician assignment to, since one technician does the
  // whole visit to one address regardless of how many devices are on it.
  const bookingGroupId = crypto.randomUUID();

  const createdRequests: { id: string; reference: string; device: DeviceInput }[] = [];
  for (let i = 0; i < devices.length; i++) {
    const d = devices[i];
    const statusHistory = [{ statusId: initialStatus.id, at: now }];

    let created: { id: string } | null = null;
    let reference = "";
    for (let attempt = 1; attempt <= 5; attempt++) {
      // Pickup & Delivery gets its own "Job ID" format (CJ-YYMMDD-NNNNN,
      // e.g. CJ-260924-00125) per the FINAL FLOW spec — a global running
      // sequence (not reset by day/year, the date is already in the prefix)
      // scoped to its own "CJ-" namespace so it never collides with the
      // on-site "HSR-{year}-" numbering.
      if (fulfillmentMode === "pickup_delivery") {
        const max = await queryOne<{ n: number }>(
          "select coalesce(max(split_part(reference, '-', 3)::int), 0)::int as n from home_service_requests where reference like 'CJ-%'"
        );
        const now2 = new Date();
        const yymmdd = `${String(now2.getFullYear()).slice(-2)}${String(now2.getMonth() + 1).padStart(2, "0")}${String(now2.getDate()).padStart(2, "0")}`;
        reference = `CJ-${yymmdd}-${String((max?.n ?? 0) + 1).padStart(5, "0")}`;
      } else {
        const max = await queryOne<{ n: number }>(
          "select coalesce(max(split_part(reference, '-', 3)::int), 0)::int as n from home_service_requests where reference like $1",
          [`HSR-${year}-%`]
        );
        reference = `HSR-${year}-${String((max?.n ?? 0) + 1).padStart(4, "0")}`;
      }
      try {
        created = await queryOne<{ id: string }>(
          `insert into home_service_requests (
            reference, customer_id, customer_name, phone, email, device_brand_id, device_model_id, device_other, service_type_id,
            issue_description, photo_data_url, street, landmark, province, city, barangay, lat, lng, preferred_datetime,
            status_id, status_history, custom_fields, vlog_consent, vlog_blur_preference, screen_quality, back_housing_color,
            assigned_technician_id, auto_assigned, branch_id, queue_branch_id, confirmation_token, confirmation_expires_at, booking_group_id,
            downpayment_required, downpayment_amount, downpayment_status, fulfillment_mode
          ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37)
          returning id`,
          [
            reference,
            customerId,
            name,
            phone,
            email,
            d.validDeviceBrandId,
            d.validDeviceModelId,
            d.finalDeviceOther,
            d.validServiceTypeId,
            d.issueDescription,
            d.photoDataUrl,
            street,
            landmark,
            province,
            city,
            barangay,
            lat,
            lng,
            preferredDatetime || null,
            initialStatus.id,
            JSON.stringify(statusHistory),
            JSON.stringify(customFields),
            vlogConsent,
            vlogBlurPreference,
            d.screenQuality,
            d.backHousingColor,
            null,
            false,
            null,
            queueBranch?.id ?? null,
            confirmationToken,
            confirmationExpiresAt,
            bookingGroupId,
            downpaymentActive,
            downpaymentAmount,
            downpaymentActive ? "pending" : "not_required",
            fulfillmentMode,
          ]
        );
        break;
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? (err as { code: string }).code : "";
        if (code === "23505" && attempt < 5) continue;
        throw err;
      }
    }
    createdRequests.push({ id: created!.id, reference, device: d });
  }

  if (fulfillmentMode === "pickup_delivery") {
    const ids = createdRequests.map((r) => r.id);
    if (pickupDeliveryAgreed) {
      await query("update home_service_requests set pickup_delivery_agreed_at=now(), pickup_delivery_agreement_version=$1 where id = any($2::uuid[])", [
        PICKUP_DELIVERY_AGREEMENT_VERSION,
        ids,
      ]);
    }
    await query(
      "update home_service_requests set pickup_delivery_fee_pesos=$1, pickup_delivery_distance_km=$2, pickup_delivery_nearest_branch_id=$3, confirmed_at=coalesce(confirmed_at, now()) where id = any($4::uuid[])",
      // The fee/distance stay by the nearest branch; the recommended
      // branch follows the owner's code-only share rule
      // (lib/pickupDeliveryRouting.ts) when set, else the nearest branch.
      [pdFee, pdQuote?.km ?? null, (await pickPickupDeliveryBranchByShare(branches))?.id ?? pdQuote?.branchId ?? null, ids]
    );
  }

  const referenceList = createdRequests.map((r) => r.reference).join(", ");

  // Quotation breakdown — computed for every booking now, not just ones with
  // an email, since the success screen (HomeServiceForm.tsx) shows it
  // directly so the customer can decide whether to confirm right there,
  // without needing to open an email at all. One combined quotation for the
  // whole booking, not one per device — the service fee is for the
  // technician's single visit to one address, so it must only ever appear
  // (and be charged) once, no matter how many devices are in the booking;
  // each device still gets its own line with its own estimated repair cost.
  const address = [street, barangay, city, province].filter(Boolean).join(", ") || "Not specified";
  // Pickup & Delivery has its own flat fee, not the per-province on-site
  // visit fee — the quotation email/PDF label it accordingly.
  const serviceFee = fulfillmentMode === "pickup_delivery" ? pdFee : serviceFeeAmount(province, city);
  const [deviceModels, servicePrices] = await Promise.all([getDeviceModels(), getServicePrices()]);
  const quotationDevices = createdRequests.map((cr) => {
    const brand = allLookups.find((l) => l.id === cr.device.validDeviceBrandId);
    const deviceModel = deviceModels.find((m) => m.id === cr.device.validDeviceModelId);
    const deviceLabel = brand ? `${brand.label} ${deviceModel?.name ?? ""}`.trim() : cr.device.finalDeviceOther || "Not specified";
    const repairCost = cr.device.serviceTypeLabel
      ? getRepairQuote(servicePrices, cr.device.serviceTypeLabel, cr.device.validDeviceModelId ?? "", cr.device.screenQuality)
      : null;
    return {
      reference: cr.reference,
      deviceLabel,
      serviceType: cr.device.serviceTypeLabel || "Not specified",
      issueDescription: cr.device.issueDescription || "—",
      repairCost,
    };
  });
  const allCostsKnown = quotationDevices.every((d) => d.repairCost !== null);
  const quotationTotal = allCostsKnown ? quotationDevices.reduce((s, d) => s + (d.repairCost ?? 0), 0) + (serviceFee ?? 0) : null;

  let smsNote = "";
  if (phone && smsConfigured()) {
    const confirmMessage =
      fulfillmentMode === "pickup_delivery"
        ? `Hi ${name || "there"}, your Ceejay Pickup & Delivery booking ${referenceList} is confirmed! No payment is needed now. We'll assign a rider and keep you updated.`
        : createdRequests.length > 1
        ? `Hi ${name || "there"}, your Ceejay repair requests ${referenceList} have been received! Please confirm your booking within ${BOOKING_CONFIRMATION_WINDOW_MINUTES} minutes on the confirmation page shown after you submitted, or it will be automatically cancelled.`
        : `Hi ${name || "there"}, your Ceejay repair request ${referenceList} has been received! Please confirm your booking within ${BOOKING_CONFIRMATION_WINDOW_MINUTES} minutes on the confirmation page shown after you submitted, or it will be automatically cancelled.`;
    try {
      await sendSms(phone, confirmMessage);
      smsNote = ` — confirmation SMS sent to ${phone}`;
    } catch (err) {
      smsNote = ` — confirmation SMS failed to send to ${phone} (${err instanceof Error ? err.message : "unknown error"})`;
    }
  }

  // Automatic quotation email — best-effort, same as the SMS confirmation
  // above: a missing RESEND_API_KEY or any other failure here must never
  // block the request itself from saving, so this always falls through to
  // logActivity below. The customer normally confirms right on the success
  // screen, but that screen is only ever shown once — if they refresh,
  // close the tab, or lose connection before clicking Confirm, the on-screen
  // button is gone and the booking is still "Pending Confirmation" until it
  // auto-voids (see the void-unconfirmed-requests cron). confirmationUrl is
  // passed through here whenever needsConfirmation produced a token at all
  // (not just for a down-payment booking), so this email is always a working
  // fallback to the same /confirm-booking page the success screen uses.
  let quoteNote = "";
  if (email && fulfillmentMode === "pickup_delivery") {
    try {
      await sendPickupDeliveryBookingConfirmedEmail(email, {
        customerName: name || "Customer",
        reference: createdRequests[0].reference,
        phone,
        deviceLabel: createdRequests.map((r) => `${r.device.finalDeviceOther || "Device not specified"} (${r.reference})`).join(", "),
        preferredDate: preferredDatetime ? formatDate(preferredDatetime) : "To be scheduled",
        address,
        amountPaid: 0,
        serviceFee: pdFee,
      });
      quoteNote = " — booking confirmation emailed";
    } catch (err) {
      quoteNote = ` — booking confirmation email failed to send (${err instanceof Error ? err.message : "unknown error"})`;
    }
  } else if (email) {
    try {
      await sendQuotationEmail(email, {
        customerName: name || "Customer",
        referenceList,
        requestDate: formatDate(now),
        devices: quotationDevices,
        preferredDate: preferredDatetime ? formatDate(preferredDatetime) : "To be confirmed",
        address,
        serviceFee,
        phone,
        confirmationUrl: confirmationToken ? `${SITE_URL}/confirm-booking/${confirmationToken}` : null,
        confirmationWindowMinutes: BOOKING_CONFIRMATION_WINDOW_MINUTES,
        downpaymentRequired: downpaymentActive,
        downpaymentAmount,
        fulfillmentMode,
      });
      quoteNote = " — quotation emailed";
    } catch (err) {
      quoteNote = ` — quotation email failed to send (${err instanceof Error ? err.message : "unknown error"})`;
    }
  }

  for (const cr of createdRequests) {
    await logActivity(
      "home_service_request",
      cr.id,
      `Request ${cr.reference} submitted and sent to the Unassigned queue for triage${smsNote}${quoteNote}`,
      "System"
    );
    await notifyAdmins(
      "new_request",
      cr.id,
      fulfillmentMode === "pickup_delivery"
        ? needsConfirmation
          ? `${name || "A customer"} submitted a new Pickup & Delivery booking ${cr.reference} — awaiting their confirmation.`
          : `${name || "A customer"} submitted a new Pickup & Delivery booking ${cr.reference} — assign a pickup rider in Admin > Pickup & Delivery.`
        : needsConfirmation
          ? `${name || "A customer"} submitted a new Home Service Request ${cr.reference} — awaiting their confirmation.`
          : `${name || "A customer"} submitted a new Home Service Request ${cr.reference} — now in the Unassigned queue.`
    );
  }

  if (phone) await query("delete from otp_codes where phone=$1", [normalizePhone(phone)]);

  revalidatePath("/admin/requests");
  revalidatePath("/admin");
  return {
    ok: true,
    references: createdRequests.map((r) => r.reference),
    downpaymentRequired: downpaymentActive,
    downpaymentAmount,
    confirmationUrl: confirmationToken ? `${SITE_URL}/confirm-booking/${confirmationToken}` : null,
    confirmationToken,
    needsConfirmation,
    quotation: {
      devices: quotationDevices.map((d) => ({ reference: d.reference, deviceLabel: d.deviceLabel, serviceType: d.serviceType, repairCost: d.repairCost })),
      serviceFee,
      total: quotationTotal,
    },
  };
}

export type { ConfirmBookingResult };

// confirmBookingRows now lives in lib/paymentProcessing.ts (see that file)
// — moved out of this "use server" module so it can't be invoked directly
// from the browser, same as the other payment-settlement functions.

// Called from the public confirm-booking page when the customer clicks the
// link in their quotation email (or, for a booking with no email, the link
// shown on the submission success screen). A multi-device booking shares
// one confirmation_token across every device's row (one link confirms all
// of them together).
export async function confirmBooking(token: string): Promise<ConfirmBookingResult> {
  const reqs = await getRequestsByConfirmationToken(token);
  if (reqs.length === 0) return { ok: false, error: "not_found" };
  if (reqs.every((r) => r.confirmedAt)) return { ok: true, references: reqs.map((r) => r.reference), alreadyConfirmed: true };
  const first = reqs[0];
  if (!first.confirmationExpiresAt || new Date(first.confirmationExpiresAt).getTime() < Date.now()) {
    return { ok: false, error: "expired" };
  }
  // Laguna/Batangas/Pampanga bookings can't be confirmed by clicking alone
  // — the QR Ph down payment has to clear first (see
  // startHomeServiceDownpayment/processHomeServiceDownpayment below), and
  // clearing it performs the confirmation itself. The confirm-booking page
  // never shows this button until the down payment is paid, but this
  // guards the server action too in case of a stale page or a direct call.
  if (first.downpaymentRequired && first.downpaymentStatus !== "paid") {
    return { ok: false, error: "downpayment_required" };
  }

  return confirmBookingRows(reqs);
}

// Wraps confirmBooking() in the (prevState, formData) => result shape
// useActionState needs, so the submission success screen (HomeServiceForm.tsx)
// can confirm the booking with one on-page button right after submitting —
// no email click required.
export async function confirmBookingFromForm(_prev: ConfirmBookingResult | undefined, formData: FormData): Promise<ConfirmBookingResult> {
  const token = str(formData, "token");
  if (!token) return { ok: false, error: "not_found" };
  return confirmBooking(token);
}

export type StartHomeServiceDownpaymentResult = { ok: false; error: string };

// Sends the customer to PayMongo's QR Ph checkout for a
// DOWNPAYMENT_PROVINCES booking's down payment — called from the
// confirm-booking page's "Pay Down Payment" button. Mirrors
// startIcloudCheck's shape: creates the session, stashes it, and redirects.
export async function startHomeServiceDownpayment(token: string): Promise<StartHomeServiceDownpaymentResult> {
  const reqs = await getRequestsByConfirmationToken(token);
  if (reqs.length === 0) return { ok: false, error: "We couldn't find this booking — the link may be invalid." };
  const first = reqs[0];
  if (!first.downpaymentRequired || first.downpaymentStatus === "paid") {
    return { ok: false, error: "No down payment is due for this booking." };
  }
  if (!first.confirmationExpiresAt || new Date(first.confirmationExpiresAt).getTime() < Date.now()) {
    return { ok: false, error: "This booking's confirmation window has expired." };
  }
  if (!first.downpaymentAmount) {
    return { ok: false, error: "This booking has no down payment amount on file — please contact us." };
  }
  if (!paymongoConfigured()) {
    return { ok: false, error: "Online payment isn't available right now — please try again later." };
  }

  let session: Awaited<ReturnType<typeof createPaymongoCheckoutSession>>;
  try {
    session = await createPaymongoCheckoutSession({
      metadata: { kind: "home_service_downpayment", token },
      amountPesos: first.downpaymentAmount,
      description:
        first.fulfillmentMode === "pickup_delivery"
          ? `Ceejay Pickup & Delivery — Booking, Diagnostic & Delivery Fee — ${reqs.map((r) => r.reference).join(", ")}`
          : `Home Service down payment — ${reqs.map((r) => r.reference).join(", ")}`,
      lineItemName:
        first.fulfillmentMode === "pickup_delivery" ? "Pickup & Delivery Booking, Diagnostic & Delivery Fee" : "Home Service Down Payment",
      // QR Ph, GCash, GrabPay plus the now-active bank direct-debit options — BPI (dob),
      // UnionBank (dob_ubp), and BDO/Landbank/Metrobank (their own
      // brankas_<bank> codes each) — see paymongo.ts's doc comment on this
      // field. No RCBC yet; no confirmed Checkout Session code for it.
      paymentMethodTypes: ["qrph", "gcash", "grab_pay", "paymaya", "shopee_pay", "card", "dob", "dob_ubp", "brankas_bdo", "brankas_landbank", "brankas_metrobank", "brankas_rcbc"],
      // Both point back to the same confirm-booking page — it always
      // re-derives payment status from the DB (with a fallback
      // re-verification against PayMongo directly), never trusting the
      // URL the browser happened to land on.
      successUrl: `${SITE_URL}/confirm-booking/${token}`,
      cancelUrl: `${SITE_URL}/confirm-booking/${token}`,
    });
  } catch {
    return { ok: false, error: "Couldn't start the payment — please try again in a moment." };
  }

  await markHomeServiceDownpaymentPending(token, session.id, session.checkoutUrl);
  redirect(session.checkoutUrl);
}


// ---------- Public Contact Form ----------

export type ContactResult = { ok: true } | { ok: false; error: string };

export async function submitContactInquiry(_prev: ContactResult | undefined, formData: FormData): Promise<ContactResult> {
  const name = str(formData, "name");
  const phone = str(formData, "phone");
  const email = str(formData, "email");
  const message = str(formData, "message");
  const branchId = str(formData, "branchId") || null;

  if (!name || !message || (!phone && !email)) {
    return { ok: false, error: "Please share your name, a way to reach you (phone or email), and your message." };
  }
  if (phone && !isValidPhone(phone)) {
    return { ok: false, error: "Please enter a valid PH mobile number, e.g. 0917 123 4567." };
  }
  if (!branchId) {
    return { ok: false, error: "Please select which branch you're asking about." };
  }

  const lookups = await getLookups();
  const leadStatuses = lookups.filter((l) => l.kind === "lead_status").sort((a, b) => a.order - b.order);
  const lead = await queryOne<{ id: string }>(
    "insert into leads (name, phone, email, source, status_id, notes, branch_id) values ($1,$2,$3,'Website',$4,$5,$6) returning id",
    [name, phone, email, leadStatuses[0]?.id ?? null, message, branchId]
  );
  await logActivity("lead", lead!.id, "Inquiry submitted via website contact form", "System");
  revalidatePath("/admin/crm");
  return { ok: true };
}

// ---------- Public Quotation Tool ----------

// The price list (Admin > Settings > Repair Pricing) is owner/admin-private
// — the only place a customer ever sees a number from it is inside their
// own emailed quotation — so the public /quote page can't be handed the
// raw service_prices rows to check client-side. This is the one server
// round-trip it makes while stepping through the wizard: given a device
// model + repair type (+ screen quality), say ONLY whether a price exists,
// never the price itself, so the page can decide whether to continue to
// the service-mode step or show the "contact a branch" fallback.
export async function checkQuoteAvailability(deviceModelId: string, serviceTypeId: string, screenQuality?: string): Promise<{ matched: boolean }> {
  if (!deviceModelId || !serviceTypeId) return { matched: false };
  const [lookups, prices] = await Promise.all([getLookups(), getServicePrices()]);
  const serviceType = lookups.find((l) => l.id === serviceTypeId && l.kind === "service_type");
  if (!serviceType) return { matched: false };
  return { matched: getRepairQuote(prices, serviceType.label, deviceModelId, screenQuality) !== null };
}

export type PublicQuoteResult = { ok: true } | { ok: false; error: string };

// Deliberately stateless — no lead/record is created, matching the "email
// only" spec: this recomputes the price server-side (never trusts a
// client-submitted number) and emails it, nothing is shown on screen or
// persisted anywhere.
export async function submitPublicQuote(_prev: PublicQuoteResult | undefined, formData: FormData): Promise<PublicQuoteResult> {
  const name = str(formData, "name");
  const email = str(formData, "email");
  const phone = str(formData, "phone");
  const deviceBrandId = str(formData, "deviceBrandId");
  const deviceModelId = str(formData, "deviceModelId");
  const serviceTypeId = str(formData, "serviceTypeId");
  const screenQuality = str(formData, "screenQuality");
  const serviceMode = str(formData, "serviceMode");
  const branchId = str(formData, "branchId") || null;
  const street = str(formData, "street");
  const barangay = str(formData, "barangay");
  const city = str(formData, "city");
  const province = str(formData, "province");

  if (!email || !isValidEmail(email)) {
    return { ok: false, error: "Please enter a valid email address." };
  }
  if (!phone || !isValidPhone(phone)) {
    return { ok: false, error: "Please enter a valid PH mobile number, e.g. 0917 123 4567." };
  }
  if (!deviceBrandId || !deviceModelId || !serviceTypeId) {
    return { ok: false, error: "Please complete the device and repair type selection." };
  }
  if (serviceMode !== "walk_in" && serviceMode !== "home_service") {
    return { ok: false, error: "Please choose Walk-in or Home Service." };
  }
  if (serviceMode === "walk_in" && !branchId) {
    return { ok: false, error: "Please select which branch you'd like to visit." };
  }
  if (serviceMode === "home_service" && (!street || !city || !province)) {
    return { ok: false, error: "Please complete your address." };
  }

  const [lookups, deviceModels, prices, branches] = await Promise.all([getLookups(), getDeviceModels(), getServicePrices(), getBranches()]);
  const brand = lookups.find((l) => l.id === deviceBrandId && l.kind === "device_brand");
  const model = deviceModels.find((m) => m.id === deviceModelId);
  const serviceType = lookups.find((l) => l.id === serviceTypeId && l.kind === "service_type");
  if (!brand || !model || !serviceType) {
    return { ok: false, error: "Something went wrong with your submission. Please try again." };
  }

  const repairCost = getRepairQuote(prices, serviceType.label, deviceModelId, screenQuality);
  if (repairCost === null) {
    return { ok: false, error: "Sorry, we don't have a price on file for that combination — please contact a branch directly." };
  }
  const deviceLabel = `${brand.label} ${model.name}`.trim();

  let serviceFee: number | null = null;
  let branchName: string | undefined;
  let address: string | undefined;
  if (serviceMode === "home_service") {
    serviceFee = serviceFeeAmount(province, city);
    address = [street, barangay ? `Brgy. ${barangay}` : null, city, province].filter(Boolean).join(", ");
  } else {
    const branch = branches.find((b) => b.id === branchId && b.active);
    if (!branch) return { ok: false, error: "Please select a valid branch." };
    branchName = branch.name;
  }

  await sendPublicQuoteEmail(email, {
    customerName: name,
    deviceLabel,
    serviceTypeLabel: serviceType.label,
    screenQuality: screenQuality || undefined,
    repairCost,
    serviceMode,
    branchName,
    address,
    serviceFee,
  });

  return { ok: true };
}

export type InstantQuoteResult =
  | {
      ok: true;
      deviceLabel: string;
      serviceTypeLabel: string;
      screenQuality: string;
      repairCost: number;
      serviceFee: number | null;
      total: number | null;
      downpaymentRequired: boolean;
      sundayOnly: boolean;
      emailed: boolean;
    }
  | { ok: false; error: string };

// Home Service quote for the /home-service ad landing page: an exact price on
// screen right away (so a visitor from an ad doesn't have to fill the whole
// booking form to learn the cost), with the email required and a copy of the
// same quotation sent to it. Like submitPublicQuote this is stateless — the
// price is recomputed here and nothing is stored.
export async function getInstantHomeQuote(_prev: InstantQuoteResult | undefined, formData: FormData): Promise<InstantQuoteResult> {
  const email = str(formData, "email").toLowerCase();
  const deviceBrandId = str(formData, "deviceBrandId");
  const deviceModelId = str(formData, "deviceModelId");
  const serviceTypeId = str(formData, "serviceTypeId");
  const screenQuality = str(formData, "screenQuality");
  const province = str(formData, "province");
  const city = str(formData, "city");

  if (!email || !isValidEmail(email)) return { ok: false, error: "Please enter a valid email address." };
  if (!deviceBrandId || !deviceModelId || !serviceTypeId) return { ok: false, error: "Please choose your device and repair type." };
  if (!province || !city) return { ok: false, error: "Please choose your province and city." };

  const [lookups, deviceModels, prices] = await Promise.all([getLookups(), getDeviceModels(), getServicePrices()]);
  const brand = lookups.find((l) => l.id === deviceBrandId && l.kind === "device_brand");
  const model = deviceModels.find((m) => m.id === deviceModelId && m.brandId === deviceBrandId);
  const serviceType = lookups.find((l) => l.id === serviceTypeId && l.kind === "service_type");
  if (!brand || !model || !serviceType) return { ok: false, error: "Something went wrong with your selection. Please try again." };
  if (EXCLUDED_FROM_HOME_SERVICE.has(serviceType.label)) {
    return { ok: false, error: "That repair can't be done as a home service. Please visit a branch." };
  }

  const repairCost = getRepairQuote(prices, serviceType.label, deviceModelId, screenQuality);
  if (repairCost === null) {
    return { ok: false, error: "We don't have a price on file for that combination yet — please contact a branch directly." };
  }
  const serviceFee = serviceFeeAmount(province, city);
  const deviceLabel = `${brand.label} ${model.name}`.trim();

  let emailed = false;
  try {
    await sendPublicQuoteEmail(email, {
      customerName: "",
      deviceLabel,
      serviceTypeLabel: serviceType.label,
      screenQuality: screenQuality || undefined,
      repairCost,
      serviceMode: "home_service",
      address: [city, province].join(", "),
      serviceFee,
    });
    emailed = true;
  } catch {
    // The price is already on screen — a failed email must not hide it.
  }

  return {
    ok: true,
    deviceLabel,
    serviceTypeLabel: serviceType.label,
    screenQuality,
    repairCost,
    serviceFee,
    total: serviceFee === null ? null : repairCost + serviceFee,
    downpaymentRequired: DOWNPAYMENT_PROVINCES.has(province),
    sundayOnly: SUNDAY_ONLY_PROVINCES.has(province),
    emailed,
  };
}

// ---------- Walk-In Registration: Email OTP Verification ----------
// Anti-spam gate — a customer must prove they control the email address
// they typed before the Walk-In pre-registration form can be submitted at
// all. Mirrors Home Service Requests' phone-based OTP gate
// (sendHomeServiceOtp/verifyHomeServiceOtp) in shape and UX, but keyed by
// email in its own table (email_otp_codes) since Walk-In verifies email,
// not phone. Unlike Semaphore's dedicated OTP route (which generates the
// code for us), Resend is plain transactional email, so this generates and
// hashes its own 6-digit code.

const WALKIN_OTP_TTL_MS = 10 * 60_000;
const WALKIN_OTP_RESEND_COOLDOWN_MS = 60_000;
const WALKIN_OTP_MAX_ATTEMPTS = 5;

function isValidEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function generateOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

export async function sendWalkInOtp(emailInput: string): Promise<SendOtpResult> {
  const email = emailInput.trim().toLowerCase();
  if (!isValidEmail(email)) return { ok: false, error: "Enter a valid email address first." };
  if (!emailConfigured()) return { ok: false, error: "Email verification is temporarily unavailable — please try again later." };

  const existing = await queryOne<{ created_at: Date }>("select created_at from email_otp_codes where email=$1", [email]);
  if (existing && Date.now() - new Date(existing.created_at).getTime() < WALKIN_OTP_RESEND_COOLDOWN_MS) {
    return { ok: false, error: "Please wait a moment before requesting another code." };
  }

  const code = generateOtpCode();
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + WALKIN_OTP_TTL_MS).toISOString();

  await query(
    `insert into email_otp_codes (email, code_hash, attempts, verified, expires_at, created_at)
     values ($1,$2,0,false,$3,now())
     on conflict (email) do update set code_hash=$2, attempts=0, verified=false, expires_at=$3, created_at=now()`,
    [email, codeHash, expiresAt]
  );

  try {
    await sendWalkInOtpEmail(email, code);
  } catch {
    return { ok: false, error: "Couldn't send the verification email — please try again in a moment." };
  }
  return { ok: true };
}

export async function verifyWalkInOtp(emailInput: string, codeInput: string): Promise<VerifyOtpResult> {
  const email = emailInput.trim().toLowerCase();
  const code = codeInput.trim();
  const row = await queryOne<{ code_hash: string; attempts: number; expires_at: Date; verified: boolean }>(
    "select code_hash, attempts, expires_at, verified from email_otp_codes where email=$1",
    [email]
  );
  if (!row) return { ok: false, error: "Send a verification code first." };
  if (row.verified) return { ok: true };
  if (new Date(row.expires_at).getTime() < Date.now()) return { ok: false, error: "That code expired — request a new one." };
  if (row.attempts >= WALKIN_OTP_MAX_ATTEMPTS) return { ok: false, error: "Too many incorrect attempts — request a new code." };

  const match = code.length > 0 && (await bcrypt.compare(code, row.code_hash));
  if (!match) {
    await query("update email_otp_codes set attempts = attempts + 1 where email=$1", [email]);
    return { ok: false, error: "Incorrect code. Please try again." };
  }
  await query("update email_otp_codes set verified=true where email=$1", [email]);
  return { ok: true };
}

export type WalkInResult = { ok: true; reference: string } | { ok: false; error: string };

// A lighter-weight cousin of submitHomeServiceRequest — a customer planning
// to bring their device into a branch in person, not booking a technician
// visit. No address/schedule/OTP/quotation-email machinery, just enough for
// the branch to know who's coming and what to expect. Lands in its own
// walkin_requests table (own reference number, own status pipeline) rather
// than as a Lead, so it's immediately visible to branch staff the same way
// Home Service Requests is, instead of being buried in the general CRM list.
export async function submitWalkInRequest(_prev: WalkInResult | undefined, formData: FormData): Promise<WalkInResult> {
  const name = str(formData, "name");
  const phone = str(formData, "phone");
  const email = str(formData, "email");
  const branchId = str(formData, "branchId") || null;
  const rawDeviceBrandId = str(formData, "deviceBrandId");
  const rawDeviceModelId = str(formData, "deviceModelId");
  const deviceOtherInput = str(formData, "deviceOther");
  const serviceTypeId = str(formData, "serviceTypeId") || null;
  const issue = str(formData, "issue");
  const preferredDate = str(formData, "preferredDate") || null;
  const photoDataUrlRaw = str(formData, "photoDataUrl");
  const photoDataUrl = photoDataUrlRaw.startsWith("data:image/") ? photoDataUrlRaw : null;

  if (!name || !phone) {
    return { ok: false, error: "Please share your name and mobile number." };
  }
  if (!isValidPhone(phone)) {
    return { ok: false, error: "Please enter a valid PH mobile number, e.g. 0917 123 4567." };
  }
  if (!email) {
    return { ok: false, error: "Please share your email address." };
  }
  if (!isValidEmail(email)) {
    return { ok: false, error: "Please enter a valid email address." };
  }
  // A misconfigured/missing Resend key must never be able to take the
  // public form down — the gate only actually applies once email sending
  // is really available, same convention as Home Service's phone OTP gate.
  if (OTP_GATE_ENABLED && emailConfigured()) {
    const otpRow = await queryOne<{ verified: boolean }>("select verified from email_otp_codes where email=$1", [email.trim().toLowerCase()]);
    if (!otpRow?.verified) return { ok: false, error: "Please verify your email address before submitting." };
  }
  if (!branchId) {
    return { ok: false, error: "Please select which branch you plan to visit." };
  }
  if (!rawDeviceBrandId) {
    return { ok: false, error: "Please select your device brand." };
  }
  if (!issue) {
    return { ok: false, error: "Please briefly describe the issue." };
  }

  const [lookups, branches] = await Promise.all([getLookups(), getBranches()]);
  const walkInStatuses = lookups.filter((l) => l.kind === "walkin_status").sort((a, b) => a.order - b.order);
  const branch = branches.find((b) => b.id === branchId);
  if (!branch) {
    return { ok: false, error: "Something went wrong with your submission. Please try again." };
  }
  // "Other — please specify" isn't a real lookup row — its <option value>
  // is the literal string "other" — so falls back to the free-typed
  // deviceOther text instead of failing the device_brand_id FK insert below.
  const validDeviceBrandId = UUID_RE.test(rawDeviceBrandId) ? rawDeviceBrandId : null;
  const deviceBrandId = validDeviceBrandId;
  const deviceModelId = validDeviceBrandId && UUID_RE.test(rawDeviceModelId) ? rawDeviceModelId : null;
  const deviceOther = deviceOtherInput;

  // Same max-based + retry-on-collision pattern used for repair_records and
  // home_service_requests — a plain count(*) undercounts once any row has
  // ever been deleted, causing every later insert to collide on the same
  // reference (the exact bug that once took down HSR submissions live).
  const year = new Date().getFullYear();
  let reference = "";
  let created: { id: string } | null = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const max = await queryOne<{ n: number }>(
      "select coalesce(max(split_part(reference, '-', 3)::int), 0)::int as n from walkin_requests where reference like $1",
      [`WI-${year}-%`]
    );
    reference = `WI-${year}-${String((max?.n ?? 0) + 1).padStart(4, "0")}`;
    try {
      created = await queryOne<{ id: string }>(
        `insert into walkin_requests
           (reference, name, phone, email, branch_id, device_brand_id, device_model_id, device_other, service_type_id, issue_description, photo_data_url, preferred_date, status_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
        [reference, name, phone, email, branchId, deviceBrandId, deviceModelId, deviceOther, serviceTypeId, issue, photoDataUrl, preferredDate, walkInStatuses[0]?.id ?? null]
      );
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "23505" && attempt < 5) continue;
      throw err;
    }
  }

  await logActivity("walkin_request", created!.id, `Walk-in pre-registration ${reference} submitted via website for ${branch.name}`, "System");
  await notifyAdminsAboutWalkIn(created!.id, `${name || "A customer"} pre-registered for a walk-in visit ${reference} at ${branch.name}.`);
  // Same convention as Home Service's phone OTP cleanup — a submitted,
  // verified code has done its job and shouldn't linger for reuse.
  await query("delete from email_otp_codes where email=$1", [email.trim().toLowerCase()]);
  revalidatePath("/admin/walk-ins");
  revalidatePath("/admin");
  return { ok: true, reference };
}

// ---------- Admin: Walk-In Registrations ----------

export async function updateWalkInStatus(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageWalkIns(user)) return;
  const id = str(formData, "id");
  const statusId = str(formData, "statusId");
  const lookups = await getLookups();
  const status = lookups.find((l) => l.id === statusId);
  if (!status) return;
  await query("update walkin_requests set status_id=$1 where id=$2", [statusId, id]);
  await logActivity("walkin_request", id, `Status changed to "${status.label}" by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/walk-ins");
  revalidatePath(`/admin/walk-ins/${id}`);
}

// Soft delete — moves it to Trash rather than permanently deleting it,
// consistent with Home Service Requests and POS records. Requires both
// section access (canManageWalkIns) and the existing shared delete
// permission (canDeleteHomeServiceRequests), same layering as every other
// entity that flows through Trash.
export async function deleteWalkInRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageWalkIns(user) || !canDeleteHomeServiceRequests(user)) return;
  const id = str(formData, "id");
  await query("update walkin_requests set deleted_at=now() where id=$1", [id]);
  await logActivity("walkin_request", id, `Moved to Trash by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/walk-ins");
  revalidatePath("/admin/trash");
  revalidatePath("/admin");
}

export async function restoreWalkInRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageWalkIns(user) || !canDeleteHomeServiceRequests(user)) return;
  const id = str(formData, "id");
  await query("update walkin_requests set deleted_at=null where id=$1", [id]);
  await logActivity("walkin_request", id, `Restored from Trash by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/walk-ins");
  revalidatePath("/admin/trash");
  revalidatePath("/admin");
}

export async function permanentlyDeleteWalkInRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageWalkIns(user) || !canDeleteHomeServiceRequests(user)) return;
  const id = str(formData, "id");
  const walkIn = await queryOne<{ reference: string }>("select reference from walkin_requests where id=$1", [id]);
  await query("delete from walkin_requests where id=$1 and deleted_at is not null", [id]);
  await logActivity("walkin_request", id, `${user!.name} permanently deleted ${walkIn?.reference ?? id}`, user!.name);
  revalidatePath("/admin/trash");
}

// ---------- Courier Service (mail-in repair, nationwide) ----------

export type CourierBookingResult =
  | { ok: true; reference: string; handoverCode: string; branch: { name: string; address: string; contactNumber: string } }
  | { ok: false; error: string };

// A customer outside the Home Service / Pickup & Delivery areas ships the
// device to a branch by courier. Lighter than submitHomeServiceRequest: no
// scheduling, map pin, distance fee or payment at booking — the customer
// pays the courier both ways, and the repair cost plus return shipping fee
// are settled before the branch ships the device back.
export async function submitCourierRequest(_prev: CourierBookingResult | undefined, formData: FormData): Promise<CourierBookingResult> {
  const name = str(formData, "name");
  const phone = str(formData, "phone");
  const email = str(formData, "email");
  const street = str(formData, "street");
  const barangay = str(formData, "barangay");
  const city = str(formData, "city");
  const province = str(formData, "province");
  const zipCode = str(formData, "zipCode");
  const landmark = str(formData, "landmark");
  const branchId = str(formData, "branchId");
  const rawDeviceBrandId = str(formData, "deviceBrandId");
  const rawDeviceModelId = str(formData, "deviceModelId");
  const deviceOther = str(formData, "deviceOther");
  const rawServiceTypeId = str(formData, "serviceTypeId");
  const issue = str(formData, "issue");
  const photoDataUrlRaw = str(formData, "photoDataUrl");
  const photoDataUrl = photoDataUrlRaw.startsWith("data:image/") ? photoDataUrlRaw : null;
  // Pickup & Delivery option 2: the customer books their own Lalamove / Grab
  // driver both ways instead of mailing the device in by parcel courier.
  const deliveryMode = str(formData, "deliveryMode") === "self_book" ? "self_book" : "courier";
  // Shown to the driver and checked by the branch before release.
  const handoverCode = deliveryMode === "self_book" ? String(randomInt(1000, 10000)) : "";

  if (!name) return { ok: false, error: "Please share your name." };
  if (!phone || !isValidPhone(phone)) return { ok: false, error: "Please enter a valid PH mobile number, e.g. 0917 123 4567." };
  if (!email || !isValidEmail(email)) return { ok: false, error: "Please enter a valid email address — we send the booking instructions there." };
  if (!street || !city || !province) return { ok: false, error: "Please fill in the address we should ship your repaired device back to." };
  if (!branchId || !UUID_RE.test(branchId)) return { ok: false, error: "Something went wrong with your submission. Please try again." };
  if (!rawDeviceBrandId) return { ok: false, error: "Please select your device brand." };
  if (!issue) return { ok: false, error: "Please briefly describe the issue." };
  if (!photoDataUrl) return { ok: false, error: "Please upload a photo of your device." };
  if (str(formData, "courierAgreed") !== "1") return { ok: false, error: "Please read and accept the Courier Service Agreement before submitting." };

  // Email OTP: the booking form verifies the customer's email first. Only
  // enforced when email sending is configured, so a missing Resend key can't
  // take the form down (same convention as the walk-in form).
  if (OTP_GATE_ENABLED && emailConfigured()) {
    const otpRow = await queryOne<{ verified: boolean }>("select verified from email_otp_codes where email=$1", [email.trim().toLowerCase()]);
    if (!otpRow?.verified) return { ok: false, error: "Please verify your email address before submitting." };
  }

  const branches = await getBranches();
  // Only the receiving branch (COURIER_RECEIVING_BRANCH_NAME) takes courier shipments.
  const branch = branches.find((b) => b.id === branchId && b.active && b.address.trim() && isCourierReceivingBranch(b.name));
  if (!branch) return { ok: false, error: "Something went wrong with your submission. Please try again." };

  const deviceBrandId = UUID_RE.test(rawDeviceBrandId) ? rawDeviceBrandId : null;
  const deviceModelId = deviceBrandId && UUID_RE.test(rawDeviceModelId) ? rawDeviceModelId : null;
  const serviceTypeId = UUID_RE.test(rawServiceTypeId) ? rawServiceTypeId : null;

  // Same max-based + retry-on-collision reference pattern as walk-ins.
  const year = new Date().getFullYear();
  let reference = "";
  let created: { id: string } | null = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const max = await queryOne<{ n: number }>(
      "select coalesce(max(split_part(reference, '-', 3)::int), 0)::int as n from courier_requests where reference like $1",
      [`CS-${year}-%`]
    );
    reference = `CS-${year}-${String((max?.n ?? 0) + 1).padStart(4, "0")}`;
    try {
      created = await queryOne<{ id: string }>(
        `insert into courier_requests
           (reference, name, phone, email, street, barangay, city, province, zip_code, landmark, branch_id,
            device_brand_id, device_model_id, device_other, service_type_id, issue_description, photo_data_url, delivery_mode, handover_code, agreed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19, now()) returning id`,
        [reference, name, phone, email, street, barangay, city, province, zipCode, landmark, branchId,
         deviceBrandId, deviceModelId, deviceOther, serviceTypeId, issue, photoDataUrl, deliveryMode, handoverCode]
      );
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "23505" && attempt < 5) continue;
      throw err;
    }
  }

  await logActivity(
    "courier_request",
    created!.id,
    deliveryMode === "self_book"
      ? `Pickup & Delivery (book your own Lalamove/Grab) ${reference} booked via website — customer brings the device to ${branch.name}, return to ${[city, province].filter(Boolean).join(", ")} (agreement ${COURIER_AGREEMENT_VERSION})`
      : `Courier Service ${reference} booked via website — ship to ${branch.name}, return to ${[city, province].filter(Boolean).join(", ")} (agreement ${COURIER_AGREEMENT_VERSION})`,
    "System"
  );
  if (emailConfigured()) {
    try {
      await sendCourierBookingEmail(email, {
        customerName: name,
        reference,
        branchName: branch.name,
        branchAddress: branch.address,
        branchContact: branch.contactNumber,
        tips: deliveryMode === "self_book" ? SELF_BOOK_PACKING_TIPS : COURIER_PACKING_TIPS,
        couriers: deliveryMode === "self_book" ? SELF_BOOK_COURIER_LIST : COURIER_LIST,
        selfShipNotice: deliveryMode === "self_book" ? SELF_BOOK_NOTICE : COURIER_SELF_SHIP_NOTICE,
        trackingReminder: deliveryMode === "self_book" ? SELF_BOOK_TRACKING_REMINDER : COURIER_TRACKING_REMINDER,
        selfBook: deliveryMode === "self_book",
        handoverCode,
      });
    } catch {
      // Best-effort — the success screen shows the same instructions.
    }
  }
  // A submitted, verified code has done its job and shouldn't linger for reuse.
  await query("delete from email_otp_codes where email=$1", [email.trim().toLowerCase()]);
  revalidatePath("/admin/courier");
  return { ok: true, reference, handoverCode, branch: { name: branch.name, address: branch.address, contactNumber: branch.contactNumber } };
}

export type CourierInboundResult = { ok: true } | { ok: false; error: string };

// Customer tells us which courier/tracking number their device is on — the
// reference + mobile number they booked with is the only credential, same
// as the /track pages.
export async function submitCourierInboundTracking(_prev: CourierInboundResult | undefined, formData: FormData): Promise<CourierInboundResult> {
  const reference = str(formData, "reference").toUpperCase();
  const phone = str(formData, "phone");
  const courier = str(formData, "courier").slice(0, 80);
  const plate = str(formData, "plate").slice(0, 20);
  const tracking = withPlate(str(formData, "trackingNumber").slice(0, 80), plate);
  if (!courier || !tracking) return { ok: false, error: "Please enter the courier and the tracking number." };
  const req = await getCourierRequestByReference(reference);
  if (!req || normalizePhone(req.phone) !== normalizePhone(phone)) return { ok: false, error: "We couldn't find that request." };
  if (req.status !== "awaiting_unit") return { ok: false, error: "This request no longer accepts shipment details." };
  await query("update courier_requests set inbound_courier=$1, inbound_tracking=$2 where id=$3", [courier, tracking, req.id]);
  await logActivity("courier_request", req.id, `Customer shipped via ${courier}, tracking ${tracking}`, req.name);
  revalidatePath("/admin/courier");
  revalidatePath(`/admin/courier/${req.id}`);
  revalidatePath("/courier-service/track");
  return { ok: true };
}

// Self-book requests carry the driver's plate number inside the tracking
// text, so the branch sees it next to the booking link when it verifies the
// driver at the counter.
function withPlate(tracking: string, plate: string): string {
  return plate ? `${tracking} · Plate ${plate.toUpperCase()}` : tracking;
}

// Self-book only: after paying, the customer books their own Lalamove / Grab
// driver for the trip back and tells us who is coming, so the branch can check
// the plate number and hand-over code before releasing the device. Stored in
// the outbound columns that staff otherwise fill in when they ship it back.
export async function submitCourierReturnBooking(_prev: CourierInboundResult | undefined, formData: FormData): Promise<CourierInboundResult> {
  const reference = str(formData, "reference").toUpperCase();
  const phone = str(formData, "phone");
  const courier = str(formData, "courier").slice(0, 80);
  const plate = str(formData, "plate").slice(0, 20);
  const tracking = withPlate(str(formData, "trackingNumber").slice(0, 80), plate);
  if (!courier || !str(formData, "trackingNumber")) return { ok: false, error: "Please enter the courier and your booking link or number." };
  if (!plate) return { ok: false, error: "Please enter the driver's plate number." };
  const req = await getCourierRequestByReference(reference);
  if (!req || normalizePhone(req.phone) !== normalizePhone(phone)) return { ok: false, error: "We couldn't find that request." };
  if (req.deliveryMode !== "self_book") return { ok: false, error: "This request doesn't use a customer-booked driver." };
  if (req.status !== "ready_to_ship" || !req.paidAt) return { ok: false, error: "You can book your return driver once your payment is confirmed." };
  await query("update courier_requests set outbound_courier=$1, outbound_tracking=$2 where id=$3", [courier, tracking, req.id]);
  await logActivity("courier_request", req.id, `Customer booked the return driver via ${courier}, ${tracking}`, req.name);
  revalidatePath("/admin/courier");
  revalidatePath(`/admin/courier/${req.id}`);
  revalidatePath("/courier-service/track");
  return { ok: true };
}

// Customer uploads a screenshot of their GCash / bank transfer receipt once
// the repair is done and the total is set. Staff verify it on the admin
// page and record the payment; the same reference + phone check as above.
export async function submitCourierPaymentProof(_prev: CourierInboundResult | undefined, formData: FormData): Promise<CourierInboundResult> {
  const reference = str(formData, "reference").toUpperCase();
  const phone = str(formData, "phone");
  const method = str(formData, "method");
  const paymentReference = str(formData, "paymentReference").slice(0, 80);
  const proof = str(formData, "proofDataUrl");
  if (!(COURIER_PAYMENT_METHODS as readonly string[]).includes(method)) return { ok: false, error: "Please choose how you paid." };
  if (!proof.startsWith("data:image/")) return { ok: false, error: "Please upload a screenshot or photo of your payment receipt." };
  const req = await getCourierRequestByReference(reference);
  if (!req || normalizePhone(req.phone) !== normalizePhone(phone)) return { ok: false, error: "We couldn't find that request." };
  if (req.status !== "ready_to_ship") return { ok: false, error: "This request isn't waiting for payment." };
  if (req.paidAt) return { ok: false, error: "Your payment was already confirmed." };
  await query("update courier_requests set payment_method=$1, payment_reference=$2, payment_proof_data_url=$3, payment_proof_at=now() where id=$4", [
    method,
    paymentReference,
    proof,
    req.id,
  ]);
  await logActivity("courier_request", req.id, `Customer uploaded proof of payment (${method}${paymentReference ? `, ref ${paymentReference}` : ""})`, req.name);
  revalidatePath("/admin/courier");
  revalidatePath(`/admin/courier/${req.id}`);
  revalidatePath("/courier-service/track");
  return { ok: true };
}

// Customer confirms the repaired device arrived. Moves "Shipped Back" to
// "Delivered" without waiting for staff to check the courier's tracking —
// same reference + phone check as the other customer actions.
export async function confirmCourierReceived(_prev: CourierInboundResult | undefined, formData: FormData): Promise<CourierInboundResult> {
  const reference = str(formData, "reference").toUpperCase();
  const phone = str(formData, "phone");
  const req = await getCourierRequestByReference(reference);
  if (!req || normalizePhone(req.phone) !== normalizePhone(phone)) return { ok: false, error: "We couldn't find that request." };
  if (req.status === "delivered") return { ok: true };
  if (req.status !== "shipped") return { ok: false, error: "This request hasn't been shipped back yet." };
  await query("update courier_requests set status='delivered', delivered_at=now() where id=$1 and status='shipped'", [req.id]);
  await logActivity("courier_request", req.id, "Customer confirmed the device was received — status changed to \"Delivered\"", req.name);
  revalidatePath("/admin/courier");
  revalidatePath(`/admin/courier/${req.id}`);
  revalidatePath("/courier-service/track");
  return { ok: true };
}

// Trash for courier requests — owner admins only, like the POS tab of Trash.
// Deleting moves a request to Trash (it disappears from the list and from the
// customer's tracking page); restoring brings it back unchanged.
export async function deleteCourierRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return;
  const id = str(formData, "id");
  const req = await getCourierRequestById(id);
  if (!req || req.deletedAt) return;
  await query("update courier_requests set deleted_at=now() where id=$1", [id]);
  await logActivity("courier_request", id, `Moved to Trash by ${user.name}`, user.name);
  revalidatePath("/admin/courier");
  revalidatePath("/admin/trash");
  revalidatePath("/courier-service/track");
  redirect("/admin/courier");
}

export async function restoreCourierRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return;
  const id = str(formData, "id");
  await query("update courier_requests set deleted_at=null where id=$1", [id]);
  await logActivity("courier_request", id, `Restored from Trash by ${user.name}`, user.name);
  revalidatePath("/admin/courier");
  revalidatePath("/admin/trash");
  revalidatePath("/courier-service/track");
}

export async function permanentlyDeleteCourierRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return;
  const id = str(formData, "id");
  const req = await queryOne<{ reference: string }>("select reference from courier_requests where id=$1 and deleted_at is not null", [id]);
  if (!req) return;
  await query("delete from courier_requests where id=$1 and deleted_at is not null", [id]);
  await logActivity("courier_request", id, `${user.name} permanently deleted ${req.reference}`, user.name);
  revalidatePath("/admin/trash");
}

// What each admin action may move a request from, and to.
const COURIER_TRANSITIONS: Record<string, { from: CourierStatus[]; to: CourierStatus }> = {
  received: { from: ["awaiting_unit"], to: "received" },
  start_repair: { from: ["received"], to: "in_repair" },
  ready: { from: ["in_repair"], to: "ready_to_ship" },
  ship: { from: ["ready_to_ship"], to: "shipped" },
  delivered: { from: ["shipped"], to: "delivered" },
  cancel: { from: ["awaiting_unit", "received", "in_repair", "ready_to_ship"], to: "cancelled" },
};

function courierAmount(fd: FormData, key: string): number | null {
  const raw = str(fd, key).replace(/,/g, "");
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// One admin action for the whole mail-in lifecycle; `intent` picks the
// step. Gated like Home Service Requests (canManageHomeServiceRequests)
// and scoped to the receiving branch.
export async function updateCourierRequest(formData: FormData) {
  const user = await getCurrentUser();
  const id = str(formData, "id");
  const intent = str(formData, "intent");
  const req = await getCourierRequestById(id);
  if (!req || req.deletedAt || !canManageCourierRequest(user, req.deliveryMode) || isBranchHidden(user, req.branchId)) return;
  const actor = user?.name ?? "Admin";
  const revalidate = () => {
    revalidatePath("/admin/courier");
    revalidatePath(`/admin/courier/${id}`);
    revalidatePath("/courier-service/track");
  };

  if (intent === "save_notes") {
    await query("update courier_requests set admin_notes=$1 where id=$2", [str(formData, "adminNotes"), id]);
    revalidate();
    return;
  }
  if (intent === "save_inbound") {
    await query("update courier_requests set inbound_courier=$1, inbound_tracking=$2 where id=$3", [
      str(formData, "inboundCourier").slice(0, 80),
      str(formData, "inboundTracking").slice(0, 80),
      id,
    ]);
    await logActivity("courier_request", id, `Inbound shipment details updated by ${actor}`, actor);
    revalidate();
    return;
  }
  if (intent === "save_amounts") {
    if (req.status !== "in_repair" && req.status !== "ready_to_ship") return;
    const repairCost = courierAmount(formData, "repairCost");
    const returnShippingFee = courierAmount(formData, "returnShippingFee");
    if (repairCost === null || returnShippingFee === null) return;
    // Changing the amounts after payment would leave a stale "paid" mark and
    // proof against a different total, so the customer must pay/upload again.
    await query("update courier_requests set repair_cost=$1, return_shipping_fee=$2, paid_at=null, payment_proof_data_url=null, payment_proof_at=null, payment_method='', payment_reference='' where id=$3", [repairCost, returnShippingFee, id]);
    await logActivity("courier_request", id, `Amounts set by ${actor}: repair ₱${repairCost}, return shipping ₱${returnShippingFee}`, actor);
    revalidate();
    return;
  }
  if (intent === "mark_paid") {
    // Staff confirm only after seeing the customer's uploaded proof.
    if (req.status !== "ready_to_ship" || req.repairCost === null || req.returnShippingFee === null || req.paidAt || !req.paymentProofAt) return;
    await query("update courier_requests set paid_at=now() where id=$1", [id]);
    await logActivity("courier_request", id, `Payment of ₱${req.repairCost + req.returnShippingFee} (${req.paymentMethod || "proof uploaded"}) confirmed by ${actor}`, actor);
    revalidate();
    return;
  }

  const step = COURIER_TRANSITIONS[intent];
  if (!step || !step.from.includes(req.status)) return;

  if (intent === "received") {
    await query("update courier_requests set status=$1, received_at=now() where id=$2", [step.to, id]);
  } else if (intent === "ready") {
    // The customer needs a final amount before the device can wait on payment.
    if (req.repairCost === null || req.returnShippingFee === null) return;
    await query("update courier_requests set status=$1 where id=$2", [step.to, id]);
  } else if (intent === "ship") {
    const courier = str(formData, "outboundCourier").slice(0, 80);
    const tracking = str(formData, "outboundTracking").slice(0, 80);
    // Never ship a device back before the repair + shipping were paid.
    if (!req.paidAt || !courier || !tracking) return;
    await query("update courier_requests set status=$1, shipped_at=now(), outbound_courier=$2, outbound_tracking=$3 where id=$4", [
      step.to,
      courier,
      tracking,
      id,
    ]);
    // Self-book customers already know their driver; no "shipped" email.
    if (req.deliveryMode === "courier" && req.email && emailConfigured()) {
      try {
        await sendCourierShippedEmail(req.email, { customerName: req.name, reference: req.reference, courier, trackingNumber: tracking });
      } catch {
        // Best-effort; the tracking page shows the same details.
      }
    }
  } else if (intent === "delivered") {
    await query("update courier_requests set status=$1, delivered_at=now() where id=$2", [step.to, id]);
  } else {
    await query("update courier_requests set status=$1 where id=$2", [step.to, id]);
  }
  await logActivity("courier_request", id, `Status changed to "${courierStatusLabel(req.deliveryMode, step.to)}" by ${actor}`, actor);
  revalidate();
}

// ---------- Public: iCloud ON/OFF Checker ----------
// Public, paid (PayMongo) SICKW.com "iCloud ON/OFF" lookup — see the
// IcloudCheck doc comment in lib/types.ts for the full status state
// machine. startIcloudCheck below only ever creates the row and sends the
// customer to PayMongo; nothing here ever calls SICKW directly — that
// only happens inside processIcloudCheckPayment, which is only ever
// reached once claimIcloudCheckAsPaid's conditional UPDATE has actually
// confirmed payment (see that function's own comment in lib/db.ts).

const IMEI_RE = /^\d{14,16}$/;
const SERIAL_RE = /^[A-Z0-9]{8,12}$/;

export type StartIcloudCheckResult = { ok: false; error: string };

export async function startIcloudCheck(_prev: StartIcloudCheckResult | undefined, formData: FormData): Promise<StartIcloudCheckResult> {
  const imei = str(formData, "imei").toUpperCase();
  if (!IMEI_RE.test(imei) && !SERIAL_RE.test(imei)) {
    return { ok: false, error: "Enter a valid 14–16 digit IMEI, or an 8–12 character serial number." };
  }
  if (!paymongoConfigured()) {
    return { ok: false, error: "Online payment isn't available right now — please try again later." };
  }

  const hdrs = await headers();
  const customerIp = hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() || null;
  const check = await createIcloudCheck(imei, customerIp);
  if (!check) return { ok: false, error: "Something went wrong — please try again." };

  let session: Awaited<ReturnType<typeof createPaymongoCheckoutSession>>;
  try {
    session = await createPaymongoCheckoutSession({
      metadata: { kind: "icloud_check", checkId: check.id },
      amountPesos: ICLOUD_CHECK_PRICE_PESOS,
      description: `iCloud ON/OFF check — ${imei}`,
      lineItemName: "iCloud Status Check",
      // Deliberately carries only the opaque check id, no payment/status
      // flag — landing on the result page proves nothing by itself, it
      // always re-derives status from the DB (see the result page).
      successUrl: `${SITE_URL}/check-icloud/result/${check.id}`,
      cancelUrl: `${SITE_URL}/check-icloud`,
    });
  } catch {
    return { ok: false, error: "Couldn't start the payment — please try again in a moment." };
  }

  await markIcloudCheckPaymentPending(check.id, session.id, session.checkoutUrl);
  redirect(session.checkoutUrl);
}


// ---------- Admin: iCloud Status Checks (Tools) ----------

// Re-runs the SICKW call for a paid check that came back check_failed —
// never touches payment state or re-charges the customer, since they
// already paid; this is purely "the API call failed, try again."
export async function retryIcloudCheck(formData: FormData) {
  const user = await getCurrentUser();
  if (!user) return;
  const id = str(formData, "id");
  const check = await getIcloudCheckById(id);
  if (!check || check.status !== "check_failed") return;

  const result = await checkIcloudStatus(check.imei);
  if (result.ok) {
    await markIcloudCheckChecked(check.id, result.icloudStatus, result.summary, result.rawResponse);
  } else {
    await markIcloudCheckFailed(check.id, result.error, result.rawResponse);
  }
  revalidatePath("/admin/tools/icloud-checks");
}

// Bookkeeping only — this app has no automated refund flow, so the actual
// refund still happens by hand in the PayMongo dashboard. This just marks
// the row so it stops showing up as an unresolved check_failed.
export async function markIcloudRefundNeeded(formData: FormData) {
  const user = await getCurrentUser();
  if (!user) return;
  const id = str(formData, "id");
  const adminNote = str(formData, "adminNote");
  await markIcloudCheckRefundNeeded(id, adminNote);
  await logActivity("icloud_check", id, `${user.name} marked an iCloud check as needing a refund`, user.name);
  revalidatePath("/admin/tools/icloud-checks");
}

// ---------- Admin: Home Service Requests ----------

// Statuses a sibling request must NOT be in to get swept into a cascaded
// (re)assignment — once a technician has actually started or finished a
// device's job, or it's cancelled, silently reassigning it out from under
// that state would be wrong even though the rest of the booking is moving.
const CASCADE_EXCLUDED_STATUSES = new Set(["In Progress", "Completed", "Cancelled"]);

// Who may act on a request from the admin side: Pickup & Delivery jobs need
// the Pickup & Delivery section (and nothing else — a P&D-only admin must
// be able to assign the technician, set status and add notes on them);
// Home Service requests need the Home Service Requests section.
function canManageRequestAdmin(user: Awaited<ReturnType<typeof getCurrentUser>>, req: Pick<HomeServiceRequest, "fulfillmentMode">) {
  return req.fulfillmentMode === "pickup_delivery" ? canManagePickupDelivery(user) : canManageHomeServiceRequests(user);
}

export async function reassignRequest(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageHomeServiceRequests(user) && !canManagePickupDelivery(user)) return;
  const requestId = str(formData, "id");
  const technicianId = str(formData, "technicianId") || null;
  const req = await getRequestById(requestId);
  if (!req) return;
  if (!canManageRequestAdmin(user, req)) return;

  const technicians = await getTechnicians();
  const tech = technicianId ? technicians.find((t) => t.id === technicianId) : null;
  const lookups = await getLookups();
  const assignedStatus = lookups.find((l) => l.kind === "request_status" && l.label === "Assigned");
  const statusLabel = (statusId: string) => lookups.find((l) => l.id === statusId)?.label ?? "";

  async function applyAssignment(target: HomeServiceRequest) {
    if (technicianId) {
      const nextBranchId = tech?.branchIds[0] ?? target.branchId;
      if (assignedStatus && target.statusId !== assignedStatus.id) {
        const statusHistory = [...target.statusHistory, { statusId: assignedStatus.id, at: new Date().toISOString() }];
        await query("update home_service_requests set assigned_technician_id=$1, auto_assigned=false, branch_id=$2, status_id=$3, status_history=$4 where id=$5", [
          technicianId,
          nextBranchId,
          assignedStatus.id,
          JSON.stringify(statusHistory),
          target.id,
        ]);
      } else {
        await query("update home_service_requests set assigned_technician_id=$1, auto_assigned=false, branch_id=$2 where id=$3", [
          technicianId,
          nextBranchId,
          target.id,
        ]);
      }
    } else {
      await query("update home_service_requests set assigned_technician_id=null, auto_assigned=false where id=$1", [target.id]);
    }
  }

  await applyAssignment(req);
  if (technicianId) {
    // SMS is reserved for the Home Service Request OTP/confirmation flow —
    // the assigned technician already gets a push notification
    // (notifyTechnician) and the customer isn't texted for every internal
    // assignment change.
    await logActivity(
      "home_service_request",
      req.id,
      `Manually reassigned to ${tech?.name ?? technicianId} by ${user?.name ?? "Admin"}`,
      user?.name ?? "Admin"
    );
    await notifyTechnician(technicianId, `New job assigned: ${req.reference} — ${req.customerName || "a customer"}`, "/technician");
  } else {
    await logActivity("home_service_request", req.id, `Unassigned by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  }

  // A technician does the whole visit to one address, so (re)assigning one
  // device in a multi-device Home Service booking cascades the same
  // technician to every other device in that booking still open enough to
  // move (see CASCADE_EXCLUDED_STATUSES) — same for clearing an assignment.
  // Doesn't apply to Pickup & Delivery: each device in a multi-device P&D
  // booking is picked up, repaired, and delivered independently (different
  // riders, different timing), so one device reaching the shop and getting
  // a technician assigned says nothing about whether a sibling device has
  // even been picked up yet.
  if (req.bookingGroupId && req.fulfillmentMode !== "pickup_delivery") {
    const siblings = (await getRequestsByBookingGroup(req.bookingGroupId)).filter(
      (s) => s.id !== req.id && !CASCADE_EXCLUDED_STATUSES.has(statusLabel(s.statusId))
    );
    for (const sibling of siblings) {
      await applyAssignment(sibling);
      await logActivity(
        "home_service_request",
        sibling.id,
        technicianId
          ? `Auto-${sibling.assignedTechnicianId ? "reassigned" : "assigned"} to ${tech?.name ?? technicianId} — same visit as ${req.reference}, updated by ${user?.name ?? "Admin"}`
          : `Unassigned — same visit as ${req.reference}, updated by ${user?.name ?? "Admin"}`,
        user?.name ?? "Admin"
      );
      revalidatePath(`/admin/requests/${sibling.id}`);
    }
  }

  revalidatePath("/admin/requests");
  revalidatePath(`/admin/requests/${requestId}`);
  if (req.fulfillmentMode === "pickup_delivery") {
    revalidatePath("/admin/pickup-delivery");
    revalidatePath(`/admin/pickup-delivery/${requestId}`);
  }
}

export async function changeRequestStatus(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageHomeServiceRequests(user) && !canManagePickupDelivery(user)) return;
  const requestId = str(formData, "id");
  const statusId = str(formData, "statusId");
  const req = await getRequestById(requestId);
  const lookups = await getLookups();
  const status = lookups.find((l) => l.id === statusId);
  if (!req || !status) return;
  if (!canManageRequestAdmin(user, req)) return;
  const statusHistory = [...req.statusHistory, { statusId, at: new Date().toISOString() }];
  const cancelled = status.label === "Cancelled";
  if (cancelled) {
    // Cancelling auto-trashes the request (reversible from Trash) so it stops
    // cluttering the active queue; the linked Customer/CRM record is a
    // separate table and is never touched, so that history stays intact.
    await query(
      "update home_service_requests set status_id=$1, status_history=$2, deleted_at=now() where id=$3",
      [statusId, JSON.stringify(statusHistory), requestId]
    );
  } else {
    await query("update home_service_requests set status_id=$1, status_history=$2 where id=$3", [statusId, JSON.stringify(statusHistory), requestId]);
  }

  let emailNote = await startTechnicianTrackingIfOnTheWay(req, status.label);
  if (cancelled && req.email) {
    try {
      await sendCancellationEmail(req.email, { customerName: req.customerName, reference: req.reference, reason: "" });
      emailNote = ` — cancellation email sent to ${req.email}`;
    } catch (err) {
      emailNote = ` — cancellation email failed to send to ${req.email} (${err instanceof Error ? err.message : "unknown error"})`;
    }
  }
  await logActivity(
    "home_service_request",
    req.id,
    `Status changed to "${status.label}" by ${user?.name ?? "Admin"}${cancelled ? " — moved to Trash" : ""}${emailNote}`,
    user?.name ?? "Admin"
  );
  revalidatePath("/admin/requests");
  revalidatePath(`/admin/requests/${requestId}`);
  revalidatePath("/technician");
  if (req.fulfillmentMode === "pickup_delivery") {
    revalidatePath("/admin/pickup-delivery");
    revalidatePath(`/admin/pickup-delivery/${requestId}`);
  }
  if (cancelled) {
    revalidatePath("/admin/pos");
    revalidatePath("/admin/sales/home-service");
    revalidatePath("/admin/sales/materials");
    revalidatePath("/admin/trash");
    revalidatePath("/admin");
  }
}

// Moves a home service request to Trash — hides it from the normal list,
// technician board, and sales reports, but it can still be restored from
// Trash. Only permanentlyDeleteHomeServiceRequest actually erases it.
// Manual "Move to Trash" (any status); changeRequestStatus/technicianUpdateStatus
// also auto-trash a request the moment its status becomes "Cancelled", so this
// is still gated by canDeleteHomeServiceRequests — owner admins always, branch
// admins only when explicitly granted (Staff Accounts).
export async function deleteHomeServiceRequest(formData: FormData) {
  const actor = await getCurrentUser();
  if (!canDeleteHomeServiceRequests(actor)) return;

  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  // A Pickup & Delivery job also needs the Pickup & Delivery section access.
  if (req?.fulfillmentMode === "pickup_delivery" && !canManagePickupDelivery(actor)) return;
  await query("update home_service_requests set deleted_at=now() where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `${actor!.name} moved ${req?.reference ?? requestId} to Trash`, actor!.name);
  revalidatePath("/admin/requests");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath("/admin/pos");
  revalidatePath("/admin/sales/home-service");
  revalidatePath("/admin/sales/materials");
  revalidatePath("/technician");
  revalidatePath("/admin/trash");
  revalidatePath("/admin");
}

export async function restoreHomeServiceRequest(formData: FormData) {
  const actor = await getCurrentUser();
  if (!canDeleteHomeServiceRequests(actor)) return;

  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  await query("update home_service_requests set deleted_at=null where id=$1", [requestId]);
  await logActivity("home_service_request", requestId, `${actor!.name} restored ${req?.reference ?? requestId} from Trash`, actor!.name);
  revalidatePath("/admin/requests");
  revalidatePath("/admin/pickup-delivery");
  revalidatePath("/admin/pos");
  revalidatePath("/admin/sales/home-service");
  revalidatePath("/admin/sales/materials");
  revalidatePath("/technician");
  revalidatePath("/admin/trash");
  revalidatePath("/admin");
}

// Actually erases a trashed home service request — its checklists
// (service_agreements), notifications, and progress notes all cascade with
// it; any POS sale tied to it just loses that reference (kept, not
// deleted). Only reachable from Trash, so a request always passes through
// the reversible trash step first.
export async function permanentlyDeleteHomeServiceRequest(formData: FormData) {
  const actor = await getCurrentUser();
  if (!canDeleteHomeServiceRequests(actor)) return;

  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  await query("delete from home_service_requests where id=$1 and deleted_at is not null", [requestId]);
  await logActivity("home_service_request", requestId, `${actor!.name} permanently deleted ${req?.reference ?? requestId}`, actor!.name);
  revalidatePath("/admin/trash");
}

export async function updateRequestNotes(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageHomeServiceRequests(user) && !canManagePickupDelivery(user)) return;
  const requestId = str(formData, "id");
  const notes = str(formData, "adminNotes");
  const target = await getRequestById(requestId);
  if (!target || !canManageRequestAdmin(user, target)) return;
  await query("update home_service_requests set admin_notes=$1 where id=$2", [notes, requestId]);
  await logActivity("home_service_request", requestId, `${user!.name} updated the admin notes`, user!.name);
  revalidatePath(`/admin/requests/${requestId}`);
}

// Waives the flat per-visit Home Service fee for a request — the fee
// itself stays computed from province as always (lib/homeServiceFees.ts);
// this only marks that this request's copy should be treated as ₱0
// wherever it's quoted/displayed. A waiver record is created and lands
// straight in Trash (deleted_at set immediately) — Trash is the only
// place it's ever managed from afterward (Restore / Delete Permanently),
// and nothing about the waiver is shown on the request itself. Gated by
// the dedicated canWaiveServiceFee permission (independent of
// canManageRequests) on top of the section-level access every action on
// this page already requires.
export async function waiveServiceFee(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageHomeServiceRequests(user) || !canWaiveServiceFee(user)) return;
  const requestId = str(formData, "id");
  const req = await getRequestById(requestId);
  if (!req || req.serviceFeeWaived) return;
  const amount = serviceFeeAmount(req.province, req.city) ?? 0;
  await query("update home_service_requests set service_fee_waived=true where id=$1", [requestId]);
  await query(
    `insert into service_fee_waivers (request_id, queue_branch_id, reference, customer_name, amount, waived_by, deleted_at)
     values ($1,$2,$3,$4,$5,$6,now())`,
    [requestId, req.queueBranchId, req.reference, req.customerName, amount, user?.name ?? "Admin"]
  );
  await logActivity("home_service_request", requestId, `Service fee waived by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath(`/admin/requests/${requestId}`);
  revalidatePath("/admin/trash");
  revalidatePath("/technician");
}

// The only way to undo a waiver — from its entry in Trash. Un-waives the
// fee on the request and clears the waiver entry.
export async function restoreServiceFeeWaiver(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageHomeServiceRequests(user) || !canWaiveServiceFee(user)) return;
  const id = str(formData, "id");
  const waiver = await queryOne<{ request_id: string }>("select request_id from service_fee_waivers where id=$1 and deleted_at is not null", [id]);
  if (!waiver) return;
  await query("update home_service_requests set service_fee_waived=false where id=$1", [waiver.request_id]);
  await query("delete from service_fee_waivers where id=$1", [id]);
  await logActivity("home_service_request", waiver.request_id, `Service fee restored (un-waived) by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath(`/admin/requests/${waiver.request_id}`);
  revalidatePath("/admin/trash");
  revalidatePath("/technician");
}

// Stops tracking a waiver — the fee stays waived on the request; this
// just clears the Trash entry, same "no more undo path" semantics as
// every other Delete Permanently action in this app.
export async function permanentlyDeleteServiceFeeWaiver(formData: FormData) {
  const user = await getCurrentUser();
  if (!canManageHomeServiceRequests(user) || !canWaiveServiceFee(user)) return;
  const id = str(formData, "id");
  await query("delete from service_fee_waivers where id=$1 and deleted_at is not null", [id]);
  revalidatePath("/admin/trash");
}

// ---------- Sales: Business Expenses ----------

export async function createExpense(formData: FormData) {
  const actor = await requireRole("owner_admin", "branch_admin");
  if (!actor) return;

  const description = str(formData, "description");
  const amount = Math.max(0, Number(str(formData, "amount")) || 0);
  const target = str(formData, "target") as Expense["target"];
  const technicianName =
    target === "technician_final_total_sales" || target === "owner_total_sales" ? str(formData, "technicianName") || null : null;
  const branchId = str(formData, "branchId") || null;
  const expenseDate = str(formData, "expenseDate") || todayDateStr();
  if (!description || amount <= 0 || !target || !branchId) return;
  if (target === "technician_final_total_sales" && !technicianName) return;

  const created = await queryOne<{ id: string }>(
    "insert into expenses (description, amount, target, technician_name, branch_id, expense_date, created_by) values ($1,$2,$3,$4,$5,$6,$7) returning id",
    [description, amount, target, technicianName, branchId, expenseDate, actor.name]
  );
  await logActivity(
    "expense",
    created!.id,
    `${actor.name} logged expense "${description}" (₱${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`,
    actor.name
  );
  revalidatePath("/admin/sales");
  revalidatePath("/admin/sales/technicians");
  revalidatePath("/admin/sales/expenses");
}

export async function deleteExpense(formData: FormData) {
  const actor = await requireRole("owner_admin", "branch_admin");
  if (!actor) return;

  const id = str(formData, "id");
  const expense = await queryOne<{ description: string; amount: string }>("select description, amount from expenses where id=$1", [id]);
  await query("delete from expenses where id = $1", [id]);
  if (expense) {
    await logActivity(
      "expense",
      id,
      `${actor.name} deleted expense "${expense.description}" (₱${Number(expense.amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`,
      actor.name
    );
  }
  revalidatePath("/admin/sales");
  revalidatePath("/admin/sales/technicians");
  revalidatePath("/admin/sales/expenses");
}

// ---------- CRM: Leads & Customers ----------

export async function createLead(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const name = str(formData, "name");
  if (!name) return;
  const lookups = await getLookups();
  const leadStatuses = lookups.filter((l) => l.kind === "lead_status").sort((a, b) => a.order - b.order);
  const lead = await queryOne<{ id: string }>(
    "insert into leads (name, phone, email, source, status_id, assigned_to, follow_up_date, notes, branch_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id",
    [
      name,
      str(formData, "phone"),
      str(formData, "email"),
      str(formData, "source"),
      leadStatuses[0]?.id ?? null,
      user?.id ?? null,
      str(formData, "followUpDate") || null,
      str(formData, "notes"),
      str(formData, "branchId") || null,
    ]
  );
  await logActivity("lead", lead!.id, `Lead created by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/crm");
}

export async function updateLeadStatus(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const leadId = str(formData, "id");
  const statusId = str(formData, "statusId");
  const lookups = await getLookups();
  const status = lookups.find((l) => l.id === statusId);
  if (!status) return;
  await query("update leads set status_id=$1 where id=$2", [statusId, leadId]);
  await logActivity("lead", leadId, `Status changed to "${status.label}" by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/crm");
  revalidatePath(`/admin/crm/${leadId}`);
}

export async function assignLead(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const leadId = str(formData, "id");
  const assignedTo = str(formData, "assignedTo") || null;
  const users = await getUsers();
  const assignee = users.find((u) => u.id === assignedTo);
  await query("update leads set assigned_to=$1 where id=$2", [assignedTo, leadId]);
  await logActivity("lead", leadId, assignee ? `Assigned to ${assignee.name} by ${user?.name ?? "Admin"}` : `Unassigned by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/crm");
  revalidatePath(`/admin/crm/${leadId}`);
}

const MAX_BROADCAST_PHOTOS = 4;

export type BroadcastResult =
  | { ok: true; scheduled: false; sent: number; failed: number; total: number }
  | { ok: true; scheduled: true; scheduledAt: string; total: number }
  | { ok: false; error: string };

// Announcements/promos go to every distinct email on file across leads and
// customers — deduped since a converted lead's email also appears on their
// customer record. Owner-admin only: this reaches people across every
// branch at once, unlike the rest of CRM which branch admins can touch
// within their own branch's leads.
//
// A blank "scheduledAt" sends immediately, same as before. A future
// "scheduledAt" instead queues a crm_broadcasts row with status "pending"
// and returns without sending anything — the send-scheduled-broadcasts
// cron (app/api/cron/send-scheduled-broadcasts) picks it up once due,
// recomputing the recipient list fresh at that time.
export async function sendCrmBroadcast(_prev: BroadcastResult | undefined, formData: FormData): Promise<BroadcastResult> {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return { ok: false, error: "Owner admin access required." };

  const subject = str(formData, "subject");
  const message = str(formData, "message");
  if (!subject || !message) return { ok: false, error: "Please provide both a subject and a message." };

  const photos = listStr(formData, "photos")
    .filter((p) => p.startsWith("data:image/"))
    .slice(0, MAX_BROADCAST_PHOTOS);

  const scheduledAtRaw = str(formData, "scheduledAt");
  const scheduledAt = scheduledAtRaw ? new Date(scheduledAtRaw) : null;
  if (scheduledAt && Number.isNaN(scheduledAt.getTime())) return { ok: false, error: "That schedule date/time isn't valid." };
  const isFutureSchedule = !!scheduledAt && scheduledAt.getTime() > Date.now();

  const recipients = await getCrmBroadcastRecipients();
  if (recipients.length === 0) return { ok: false, error: "No leads or customers have an email on file." };

  if (isFutureSchedule) {
    await createCrmBroadcast({
      subject,
      message,
      photos,
      scheduledAt,
      status: "pending",
      recipientEstimate: recipients.length,
      sentCount: 0,
      failedCount: 0,
      createdBy: user.name,
      sentAt: null,
    });
    revalidatePath("/admin/crm/broadcast");
    return { ok: true, scheduled: true, scheduledAt: scheduledAt!.toISOString(), total: recipients.length };
  }

  let sent = 0;
  let failed = 0;
  for (const email of recipients) {
    try {
      await sendBroadcastEmail(email, { subject, message, photos });
      sent++;
    } catch {
      failed++;
    }
  }

  await createCrmBroadcast({
    subject,
    message,
    photos,
    scheduledAt: null,
    status: failed === recipients.length ? "failed" : "sent",
    recipientEstimate: recipients.length,
    sentCount: sent,
    failedCount: failed,
    createdBy: user.name,
    sentAt: new Date(),
  });
  revalidatePath("/admin/crm/broadcast");

  return { ok: true, scheduled: false, sent, failed, total: recipients.length };
}

// Cancels a still-pending scheduled broadcast before the cron sends it —
// no-ops if it already sent (cancelCrmBroadcast only touches status='pending' rows).
export async function cancelScheduledBroadcast(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return;
  const id = str(formData, "id");
  if (!id) return;
  await cancelCrmBroadcast(id);
  revalidatePath("/admin/crm/broadcast");
}

export async function addLeadNote(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const leadId = str(formData, "id");
  const note = str(formData, "note");
  const followUpDate = str(formData, "followUpDate");
  const emailToCustomer = formData.has("emailToCustomer");
  if (!note) return;
  if (followUpDate) {
    await query("update leads set notes = notes || case when notes = '' then '' else E'\\n' end || $1, follow_up_date=$2 where id=$3", [note, followUpDate, leadId]);
  } else {
    await query("update leads set notes = notes || case when notes = '' then '' else E'\\n' end || $1 where id=$2", [note, leadId]);
  }

  let emailNote = "";
  if (emailToCustomer) {
    const lead = await queryOne<{ name: string; email: string }>("select name, email from leads where id=$1", [leadId]);
    if (lead?.email) {
      try {
        await sendLeadReplyEmail(lead.email, { customerName: lead.name, message: note });
        emailNote = ` — emailed to ${lead.email}`;
      } catch (err) {
        emailNote = ` — email failed to send to ${lead.email} (${err instanceof Error ? err.message : "unknown error"})`;
      }
    } else {
      emailNote = " — no email on file, not sent";
    }
  }

  await logActivity("lead", leadId, `Note added by ${user?.name ?? "Admin"}: ${note}${emailNote}`, user?.name ?? "Admin");
  revalidatePath(`/admin/crm/${leadId}`);
}

export async function convertLeadToCustomer(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const leadId = str(formData, "id");
  const lead = await queryOne<{ id: string; customer_id: string | null; name: string; phone: string; email: string; source: string }>(
    "select id, customer_id, name, phone, email, source from leads where id=$1",
    [leadId]
  );
  if (!lead) return;

  let customerId = lead.customer_id;
  if (!customerId) {
    const created = await queryOne<{ id: string }>(
      "insert into customers (name, phone, email, source, notes) values ($1,$2,$3,$4,$5) returning id",
      [lead.name, lead.phone, lead.email, lead.source || "Referral", `Converted from lead ${lead.id}`]
    );
    customerId = created!.id;
    await query("update leads set customer_id=$1 where id=$2", [customerId, leadId]);
  }
  const lookups = await getLookups();
  const converted = lookups.find((l) => l.kind === "lead_status" && l.label === "Converted");
  if (converted) await query("update leads set status_id=$1 where id=$2", [converted.id, leadId]);

  await logActivity("lead", leadId, `Converted to customer by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  await logActivity("customer", customerId, `Created via lead conversion by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/crm");
  revalidatePath(`/admin/crm/${leadId}`);
}

export async function createCustomer(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const name = str(formData, "name");
  if (!name) return;
  const customer = await queryOne<{ id: string }>(
    "insert into customers (name, phone, email, street, province, landmark, source, notes) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id",
    [
      name,
      str(formData, "phone"),
      str(formData, "email"),
      str(formData, "street"),
      str(formData, "province"),
      str(formData, "landmark"),
      str(formData, "source") || "Walk-in",
      str(formData, "notes"),
    ]
  );
  await logActivity("customer", customer!.id, `Customer created by ${user?.name ?? "Admin"}`, user?.name ?? "Admin");
  revalidatePath("/admin/crm");
}

export async function addCustomerNote(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const customerId = str(formData, "id");
  const note = str(formData, "note");
  if (!note) return;
  await query("update customers set notes = notes || case when notes = '' then '' else E'\\n' end || $1 where id=$2", [note, customerId]);
  await logActivity("customer", customerId, `Note added by ${user?.name ?? "Admin"}: ${note}`, user?.name ?? "Admin");
  revalidatePath(`/admin/crm/${customerId}`);
}

// Logs one message into a lead/customer's Conversation thread — a
// chat-style timeline distinct from the single freeform "notes" field,
// so staff can record the actual back-and-forth (calls, texts, emails, or
// just a quick note) in order, not just a running summary blurb.
export async function addConversationMessage(formData: FormData) {
  const user = await getCurrentUser();
  if (!canAccessCrm(user)) return;
  const entityType = str(formData, "entityType");
  if (entityType !== "lead" && entityType !== "customer") return;
  const entityId = str(formData, "entityId");
  const message = str(formData, "message");
  if (!message) return;
  const direction = str(formData, "direction") === "inbound" ? "inbound" : "outbound";
  const channelRaw = str(formData, "channel");
  const channel = (["note", "call", "sms", "email", "chat"] as const).includes(channelRaw as never) ? channelRaw : "note";

  await query(
    "insert into conversations (entity_type, entity_id, channel, direction, message, staff_name) values ($1,$2,$3,$4,$5,$6)",
    [entityType, entityId, channel, direction, message, user?.name ?? "Staff"]
  );
  revalidatePath(`/admin/crm/${entityId}`);
}

// ---------- Technician view ----------

// ---------- Live technician tracking ----------

// Called after any status change: the first time a request goes "En Route",
// mints its tracking token and emails the customer the live map link
// (/track-technician/<token>). Email/push only, deliberately — SMS credits
// are reserved for OTP, so this never spends one on a tracking notification.
// Returns a note for the activity log.
async function startTechnicianTrackingIfOnTheWay(req: HomeServiceRequest, newStatusLabel: string): Promise<string> {
  // Pickup & Delivery devices are repaired in-shop, not visited at the
  // customer's address — a technician going "En Route" there just means
  // walking to their bench, not heading to the customer, so this (Home
  // Service-only) "technician is on the way to you" tracking/email must
  // never fire for it. The delivery leg has its own rider tracking instead.
  if (req.fulfillmentMode === "pickup_delivery") return "";
  if (!isOnTheWayStatus(newStatusLabel) || req.trackingToken) return "";
  const token = crypto.randomUUID().replace(/-/g, "");
  await query("update home_service_requests set tracking_token=$1 where id=$2", [token, req.id]);
  if (req.customerId) {
    // Best-effort — a customer who never registered the app (or hasn't
    // granted notification permission) simply has no tokens to send to.
    sendCustomerPush(
      req.customerId,
      "Your technician is on the way",
      `Track your technician's live location for repair ${req.reference}.`,
      `/track-technician/${token}`,
    ).catch(() => {});
  }
  if (!req.email) return " — no customer email on file, tracking link not sent";
  if (!emailConfigured()) return " — email not configured, tracking link not sent";

  // Link back to whichever deployment the technician is using (so a
  // Preview deployment emails a Preview link), falling back to SITE_URL.
  const hdrs = await headers();
  const host = hdrs.get("x-forwarded-host") ?? hdrs.get("host");
  const origin = host ? `${hdrs.get("x-forwarded-proto") ?? "https"}://${host}` : SITE_URL;
  const trackingUrl = `${origin}/track-technician/${token}`;
  const technicianName = (await getTechnicians()).find((t) => t.id === req.assignedTechnicianId)?.name ?? "Your technician";
  try {
    await sendTechnicianOnTheWayEmail(req.email, { customerName: req.customerName, reference: req.reference, technicianName, trackingUrl });
    return ` — tracking link emailed to ${req.email}`;
  } catch (err) {
    return ` — tracking email failed to send to ${req.email} (${err instanceof Error ? err.message : "unknown error"})`;
  }
}


export async function technicianUpdateStatus(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "technician") return;
  const requestId = str(formData, "id");
  const statusId = str(formData, "statusId");
  const note = str(formData, "note");
  const req = await getRequestById(requestId);
  const lookups = await getLookups();
  const status = lookups.find((l) => l.id === statusId && l.kind === "request_status");
  // Only the technician assigned to this job may move it.
  if (!req || !status || req.assignedTechnicianId !== user.technicianId) return;
  // "Pending Confirmation" is a customer/admin-side booking state, and
  // "Completed" only ever happens automatically once the Post-Repair
  // checklist is submitted (submitChecklist) — a technician is never
  // allowed to set either manually. Mirrors the restriction already
  // applied client-side in TechnicianBoard.tsx's status dropdown. A no-op
  // change (already at that status) is still allowed through, so saving a
  // note alone never fails.
  if (statusId !== req.statusId && (status.label === "Pending Confirmation" || status.label === "Completed")) return;

  const statusHistory = [...req.statusHistory, { statusId, at: new Date().toISOString() }];
  const adminNotes = note ? (req.adminNotes ? `${req.adminNotes}\n[${user?.name}] ${note}` : `[${user?.name}] ${note}`) : req.adminNotes;
  const cancelled = status.label === "Cancelled";
  // Cancelling auto-trashes the request (reversible from Trash); the linked
  // Customer/CRM record lives in a separate table and is untouched.
  await query(
    `update home_service_requests set status_id=$1, status_history=$2, admin_notes=$3${cancelled ? ", deleted_at=now()" : ""} where id=$4`,
    [statusId, JSON.stringify(statusHistory), adminNotes, requestId]
  );

  let emailNote = await startTechnicianTrackingIfOnTheWay(req, status.label);
  if (cancelled && req.email) {
    try {
      await sendCancellationEmail(req.email, { customerName: req.customerName, reference: req.reference, reason: note });
      emailNote = ` — cancellation email sent to ${req.email}`;
    } catch (err) {
      emailNote = ` — cancellation email failed to send to ${req.email} (${err instanceof Error ? err.message : "unknown error"})`;
    }
  }
  await logActivity(
    "home_service_request",
    req.id,
    `Status updated to "${status.label}" by technician ${user?.name ?? ""}${note ? ` — ${note}` : ""}${cancelled ? " — moved to Trash" : ""}${emailNote}`,
    user?.name ?? "Technician"
  );
  // Only on the transition into On the Way, so re-saving the same status
  // (e.g. just adding a note) doesn't notify again.
  const previousStatus = lookups.find((l) => l.id === req.statusId);
  if (isOnTheWayStatus(status.label) && !isOnTheWayStatus(previousStatus?.label)) {
    try {
      await notifyAdmins(
        "technician_on_the_way",
        req.id,
        `🛵 ${user?.name ?? "A technician"} is on the way to ${req.customerName} (${req.reference}).`
      );
    } catch {
      // Needs migration 0070 (the new notification type) — never fail the
      // status update over the alert.
    }
  }
  if (status.label === "In Progress") {
    await notifyAdmins(
      "request_in_progress",
      req.id,
      `${user?.name ?? "A technician"} started work on ${req.reference} (${req.customerName}) — pre-repair checklist is now open.`
    );
  }
  revalidatePath("/technician");
  revalidatePath(`/technician/requests/${requestId}/updates`);
  revalidatePath("/admin/requests");
  revalidatePath(`/admin/requests/${requestId}`);
  if (req.fulfillmentMode === "pickup_delivery") {
    revalidatePath("/admin/pickup-delivery");
    revalidatePath(`/admin/pickup-delivery/${requestId}`);
  }
  revalidatePath("/admin");
  if (cancelled) {
    revalidatePath("/admin/pos");
    revalidatePath("/admin/sales/home-service");
    revalidatePath("/admin/sales/materials");
    revalidatePath("/admin/trash");
  }
}

// Free-form work-in-progress notes — the technician can save this repeatedly
// while the job is open, unlike the one-shot signed checklist below.
export async function saveRepairProgress(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || user.role !== "technician") return;

  const requestId = str(formData, "requestId");
  const req = await getRequestById(requestId);
  if (!req || req.assignedTechnicianId !== user.technicianId) return;

  await query(
    `insert into repair_progress (request_id, inspection_results, progress_notes, parts_replaced, other_details, updated_by, updated_at)
     values ($1,$2,$3,$4,$5,$6,now())
     on conflict (request_id) do update set
       inspection_results=$2, progress_notes=$3, parts_replaced=$4, other_details=$5, updated_by=$6, updated_at=now()`,
    [requestId, str(formData, "inspectionResults"), str(formData, "progressNotes"), str(formData, "partsReplaced"), str(formData, "otherDetails"), user.name]
  );

  await logActivity("home_service_request", requestId, `Repair progress notes updated by ${user.name}`, user.name);

  revalidatePath(`/technician/requests/${requestId}/checklist`);
  revalidatePath(`/admin/requests/${requestId}`);
}

// ---------- Pre-Repair / Post-Repair Checklists ----------

export type SubmitChecklistResult = { ok: true; agreementId: string; phase: ChecklistPhase } | { ok: false; error: string };

export async function submitChecklist(_prev: SubmitChecklistResult | undefined, formData: FormData): Promise<SubmitChecklistResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "You must be signed in to submit a checklist." };

  const requestId = str(formData, "requestId") || null;
  const repairRecordId = str(formData, "repairRecordId") || null;
  const phase = str(formData, "phase") as ChecklistPhase;
  if (phase !== "pre_repair" && phase !== "post_repair") return { ok: false, error: "Invalid checklist phase." };
  if (!requestId && !repairRecordId) return { ok: false, error: "Missing target for this checklist." };

  let req: Awaited<ReturnType<typeof getRequestById>> = null;
  let record: Awaited<ReturnType<typeof getRepairRecordById>> = null;
  let customerName: string;
  let deviceLabel: string;
  let branchId: string | null;
  let technicianId: string | null;
  let technicianName: string;

  if (requestId) {
    if (user.role !== "technician") return { ok: false, error: "You must be signed in as the assigned technician." };
    req = await getRequestById(requestId);
    if (!req) return { ok: false, error: "Request not found." };
    if (req.assignedTechnicianId !== user.technicianId) {
      return { ok: false, error: "This job isn't assigned to you." };
    }
    const technicians = await getTechnicians();
    const technician = technicians.find((t) => t.id === user.technicianId);
    const lookups = await getLookups();
    const brand = lookups.find((l) => l.id === req!.deviceBrandId);
    const deviceModels = await query<{ id: string; name: string }>("select id, name from device_models where id=$1", [req.deviceModelId]);
    const model = deviceModels[0];
    customerName = req.customerName;
    deviceLabel = brand ? `${brand.label} ${model?.name ?? ""}`.trim() : req.deviceOther || "Device";
    branchId = req.branchId;
    technicianId = user.technicianId;
    technicianName = technician?.name ?? user.name;
  } else {
    if (user.role !== "owner_admin" && user.role !== "branch_admin") return { ok: false, error: "You must be signed in as an admin." };
    record = await getRepairRecordById(repairRecordId!);
    if (!record) return { ok: false, error: "Repair record not found." };
    customerName = record.customerName;
    deviceLabel = record.deviceModel || "Device";
    branchId = null;
    technicianId = null;
    technicianName = record.technicianName || user.name;
  }

  const agreements = requestId ? await getServiceAgreementsForRequest(requestId) : await getServiceAgreementsForRepairRecord(repairRecordId!);
  const existingForPhase = agreements.find((a) =>
    requestId ? a.requestId === requestId && a.phase === phase : a.repairRecordId === repairRecordId && a.phase === phase
  );
  if (existingForPhase) return { ok: false, error: "This checklist has already been completed." };

  const preAgreement = agreements.find((a) =>
    requestId ? a.requestId === requestId && a.phase === "pre_repair" : a.repairRecordId === repairRecordId && a.phase === "pre_repair"
  );
  if (phase === "post_repair" && !preAgreement) {
    return { ok: false, error: "Complete the pre-repair checklist first." };
  }

  const items: ChecklistItem[] = CHECKLIST_TEMPLATE.map((t) => {
    const result = str(formData, `result_${t.key}`) as ChecklistResult;
    return {
      ...t,
      result: result === "pass" || result === "fail" || result === "na" ? result : null,
      notes: str(formData, `notes_${t.key}`),
    };
  });
  if (items.some((i) => !i.result)) {
    return { ok: false, error: "Please mark every checklist item as Pass, Fail, or N/A before completing." };
  }

  let agreedToTerms = false;
  if (phase === "post_repair") {
    agreedToTerms = formData.has("agreedToTerms");
    if (!agreedToTerms) {
      return { ok: false, error: "The customer must acknowledge the terms and conditions." };
    }
  }

  // Pickup & Delivery: the customer isn't at the shop to sign. Their side is
  // the Pickup & Delivery Agreement accepted at booking plus the rider's
  // pickup condition checklist, so the customer signature is optional here
  // (stored as null) and only the technician signs.
  const customerPresent = !(req && req.fulfillmentMode === "pickup_delivery");
  const customerSignatureRaw = str(formData, "customerSignature");
  if (customerPresent && !customerSignatureRaw.startsWith("data:image/")) {
    return { ok: false, error: "Customer signature is required." };
  }
  const customerSignatureDataUrl: string | null = customerSignatureRaw.startsWith("data:image/") ? customerSignatureRaw : null;

  const technicianSignatureDataUrl = str(formData, "technicianSignature");
  if (!technicianSignatureDataUrl.startsWith("data:image/")) {
    return { ok: false, error: "Technician signature is required." };
  }

  let receiptPhotoDataUrl: string | null = null;
  let warrantyCoverage = "";
  let cost = 0;
  let partsCost = 0;
  let laborCost = 0;
  let otherExpenses = 0;
  if (phase === "post_repair") {
    // Required on the technician/home-service flow (device photo). Optional
    // on the admin/POS flow (receipt photo) — not every walk-in repair has
    // a paper receipt to photograph.
    const receiptPhotoRaw = str(formData, "receiptPhotoDataUrl");
    const hasPhoto = receiptPhotoRaw.startsWith("data:image/");
    if (requestId && !hasPhoto) {
      return { ok: false, error: "A photo of the device is required to complete and close this case." };
    }
    receiptPhotoDataUrl = hasPhoto ? receiptPhotoRaw : null;
    warrantyCoverage = str(formData, "warrantyCoverage");
    if (!warrantyCoverage) {
      return { ok: false, error: "Warranty coverage for this repair is required." };
    }
    if (requestId) {
      const costRaw = str(formData, "cost");
      if (!costRaw) return { ok: false, error: "Price of the repair is required." };
      cost = Math.max(0, Number(costRaw) || 0);
      partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);
      // The service fee is the one the customer was quoted when they booked
      // (province/city, Pickup & Delivery flat fee, or ₱0 if waived) — stored
      // in labor_cost so every Home Service report/receipt keeps reading
      // "Repair Price + labor_cost" as the customer's Total Amount. Never
      // taken from the form: the technician only types the Repair Price and
      // the internal Parts/Material Cost. Other Expenses isn't collected on
      // this flow at all. ₱0 for every device after the first in a
      // multi-device on-site booking — one visit, one fee.
      laborCost = requestServiceFee(req!, await isFirstHomeServiceBookingInGroup(req!));
      otherExpenses = 0;
    }
  }

  const prefix = phase === "pre_repair" ? "PRC" : "SA";
  const phaseCount = await queryOne<{ n: string }>("select count(*)::int as n from service_agreements where phase=$1", [phase]);
  const reference = `${prefix}-${new Date().getFullYear()}-${String(Number(phaseCount!.n) + 1).padStart(4, "0")}`;

  const created = await queryOne<{ id: string }>(
    `insert into service_agreements (
      request_id, repair_record_id, phase, reference, customer_name, device_label, branch_id, technician_id, technician_name,
      items, summary_notes, agreed_to_terms, customer_signature_data_url, technician_signature_data_url, receipt_photo_data_url, warranty_coverage, cost, parts_cost, labor_cost, other_expenses
    ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
    returning id`,
    [
      requestId,
      repairRecordId,
      phase,
      reference,
      customerName,
      deviceLabel,
      branchId,
      technicianId,
      technicianName,
      JSON.stringify(items),
      str(formData, "summaryNotes"),
      agreedToTerms,
      customerSignatureDataUrl,
      technicianSignatureDataUrl,
      receiptPhotoDataUrl,
      warrantyCoverage,
      cost,
      partsCost,
      laborCost,
      otherExpenses,
    ]
  );
  const agreementId = created!.id;

  if (req) {
    if (phase === "pre_repair") {
      await logActivity(
        "home_service_request",
        req.id,
        `Pre-repair checklist ${reference} completed by ${technicianName} — post-repair checklist is now open.`,
        technicianName
      );
    } else {
      const now = new Date().toISOString();
      const postNotes = str(formData, "summaryNotes");
      const lookups = await getLookups();
      const serviceType = lookups.find((l) => l.id === req.serviceTypeId);
      const completedReq = req;

      const completedStatus = lookups.find((l) => l.kind === "request_status" && l.label === "Completed");
      if (completedStatus && req.statusId !== completedStatus.id) {
        const statusHistory = [...req.statusHistory, { statusId: completedStatus.id, at: now }];
        await query("update home_service_requests set status_id=$1, status_history=$2 where id=$3", [completedStatus.id, JSON.stringify(statusHistory), req.id]);
      }

      await logActivity(
        "home_service_request",
        req.id,
        `Post-repair checklist ${reference} completed by ${technicianName} — case auto-marked Completed. Pre-repair (${preAgreement?.reference ?? "—"}) and post-repair (${reference}) checklists.`,
        technicianName
      );
      if (req.fulfillmentMode === "pickup_delivery") {
        revalidatePath("/admin/pickup-delivery");
        revalidatePath(`/admin/pickup-delivery/${req.id}`);
        revalidatePath(`/technician/requests/${req.id}/updates`);
      }

      // The receipt PDF (embedding up to 5 images: pre/post signatures + the
      // device photo) and the outbound email call are the slow, network-
      // dependent part of finishing a job. The checklist itself is already
      // safely saved above by the time this runs — making the technician's
      // phone hold a stable connection through this part too, on a mobile
      // signal in the field, risks the request timing out or the connection
      // dropping mid-upload (which surfaces as a blank "page couldn't load"
      // crash, not a clean error). Deferred to run after the response
      // instead of blocking it; see also submitManualChecklist below.
      waitUntil(
        (async () => {
          let emailNote = "no email on file — receipt not emailed";
          if (completedReq.email) {
            try {
              await sendRepairReceiptEmail(completedReq.email, {
                customerName: completedReq.customerName,
                reference: completedReq.reference,
                serviceDate: now.slice(0, 10),
                deviceLabel,
                natureOfRepair: [serviceType?.label, completedReq.issueDescription].filter(Boolean).join(" — "),
                warrantyCoverage,
                postNotes,
                repairCost: cost,
                serviceFee: laborCost, // parts/material cost is internal-only, not part of this figure
                technicianName,
                preItems: preAgreement?.items ?? [],
                postItems: items,
                preCustomerSignature: preAgreement?.customerSignatureDataUrl ?? null,
                preTechnicianSignature: preAgreement?.technicianSignatureDataUrl ?? null,
                postCustomerSignature: customerSignatureDataUrl,
                postTechnicianSignature: technicianSignatureDataUrl,
                receiptPhoto: receiptPhotoDataUrl,
                photoLabel: "Photo of Device",
              });
              await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, agreementId]);
              if (preAgreement) await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, preAgreement.id]);
              emailNote = `receipt emailed to ${completedReq.email}`;
            } catch (err) {
              emailNote = `receipt email failed to send to ${completedReq.email} (${err instanceof Error ? err.message : "unknown error"})`;
            }
          }
          await notifyAdmins(
            "checklist_completed",
            completedReq.id,
            `${technicianName} completed the post-repair checklist for ${completedReq.reference} (${completedReq.customerName}) — case marked Completed${
              completedReq.fulfillmentMode === "pickup_delivery" ? " and Ready for Delivery: assign a delivery rider in Admin > Pickup & Delivery" : ""
            }. ${emailNote}.`
          );
        })()
      );
    }
    revalidatePath("/technician");
    revalidatePath("/admin/requests");
    revalidatePath(`/admin/requests/${requestId}`);
    revalidatePath("/admin");
  } else if (record) {
    if (phase === "pre_repair") {
      if (record.customerId) {
        await logActivity(
          "customer",
          record.customerId,
          `Pre-repair checklist ${reference} completed by ${technicianName} for ${record.reference} — saved as pending, post-repair checklist still open`,
          user.name
        );
      }
    } else {
      const postNotes = str(formData, "summaryNotes");
      let emailNote = "no email on file — receipt not emailed";
      if (record.email) {
        try {
          await sendRepairReceiptEmail(record.email, {
            customerName: record.customerName,
            reference: record.reference,
            serviceDate: record.serviceDate,
            deviceLabel,
            natureOfRepair: [record.reportedProblem, record.servicePerformed].filter(Boolean).join(" — "),
            warrantyCoverage,
            postNotes,
            repairCost: record.cost,
            serviceFee: record.laborCost,
            technicianName,
            preItems: preAgreement?.items ?? [],
            postItems: items,
            preCustomerSignature: preAgreement?.customerSignatureDataUrl ?? null,
            preTechnicianSignature: preAgreement?.technicianSignatureDataUrl ?? null,
            postCustomerSignature: customerSignatureDataUrl,
            postTechnicianSignature: technicianSignatureDataUrl,
            receiptPhoto: receiptPhotoDataUrl,
          });
          const now = new Date().toISOString();
          await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, agreementId]);
          if (preAgreement) await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, preAgreement.id]);
          emailNote = `receipt emailed to ${record.email}`;
        } catch (err) {
          emailNote = `receipt email failed to send to ${record.email} (${err instanceof Error ? err.message : "unknown error"})`;
        }
      }
      if (record.customerId) {
        await logActivity(
          "customer",
          record.customerId,
          `Post-repair checklist ${reference} completed by ${technicianName} for ${record.reference} — ${emailNote}`,
          user.name
        );
      }
    }
    revalidatePath("/admin/pos");
    revalidatePath(`/admin/pos/${repairRecordId}`);
    revalidatePath(`/admin/pos/${repairRecordId}/checklist`);
  }

  return { ok: true, agreementId, phase };
}

// Lets a technician self-correct the Repair Price / Parts-Material Cost on
// their own completed Post-Repair checklist (e.g. a typo at submission
// time) — capped at MAX_PRICE_EDITS so it stays a correction tool, not an
// open price field. The service fee is re-derived from the request on every
// edit (same rule as submitChecklist), so an edit also repairs an older
// record whose fee was typed by hand.
export type UpdateAgreementPriceResult = { ok: true } | { ok: false; error: string };

export async function updateAgreementPrice(
  _prev: UpdateAgreementPriceResult | undefined,
  formData: FormData
): Promise<UpdateAgreementPriceResult> {
  const user = await getCurrentUser();
  if (!user || user.role !== "technician") return { ok: false, error: "You must be signed in as a technician." };

  const agreementId = str(formData, "agreementId");
  const agreements = await getServiceAgreements();
  const agreement = agreements.find((a) => a.id === agreementId);
  if (!agreement) return { ok: false, error: "Checklist not found." };
  if (agreement.phase !== "post_repair" || !agreement.requestId) return { ok: false, error: "This checklist can't be price-edited." };

  const req = await getRequestById(agreement.requestId);
  if (!req || req.assignedTechnicianId !== user.technicianId) return { ok: false, error: "This job isn't assigned to you." };

  if (agreement.priceEditCount >= MAX_PRICE_EDITS) {
    return { ok: false, error: `You've already used all ${MAX_PRICE_EDITS} price edits for this job.` };
  }

  const cost = Math.max(0, Number(str(formData, "cost")) || 0);
  const laborCost = requestServiceFee(req, await isFirstHomeServiceBookingInGroup(req));
  const partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);

  await query("update service_agreements set cost=$1, labor_cost=$2, parts_cost=$3, price_edit_count=price_edit_count+1 where id=$4", [
    cost,
    laborCost,
    partsCost,
    agreementId,
  ]);
  await logActivity(
    "home_service_request",
    req.id,
    `${user.name} edited the repair price on ${agreement.reference} (edit ${agreement.priceEditCount + 1}/${MAX_PRICE_EDITS})`,
    user.name
  );
  revalidatePath("/technician");
  revalidatePath(`/technician/requests/${req.id}/checklist`);
  revalidatePath("/admin/requests");
  revalidatePath(`/admin/requests/${req.id}`);
  return { ok: true };
}

// Same fields as updateAgreementPrice above (Repair Price + Parts/Material
// Cost — the Service Fee stays derived from the request via
// requestServiceFee, never freely typed here either), but for an
// owner/branch admin correcting a mistake from the request's own detail
// page (Admin > Home Service Requests > [request]) rather than the
// assigned technician self-correcting from their own job. Deliberately
// uncapped — MAX_PRICE_EDITS is a guardrail on a technician's own
// self-correction allowance, not a limit on the shop's own data-correction
// tool — and gated on canManageHomeServiceRequests (the same access the
// request page itself requires) instead of "assigned to me".
export type UpdateAgreementPriceAdminResult = { ok: true } | { ok: false; error: string };

export async function updateAgreementPriceAdmin(
  _prev: UpdateAgreementPriceAdminResult | undefined,
  formData: FormData
): Promise<UpdateAgreementPriceAdminResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "You don't have access to edit this." };

  const agreementId = str(formData, "agreementId");
  const agreements = await getServiceAgreements();
  const agreement = agreements.find((a) => a.id === agreementId);
  if (!agreement) return { ok: false, error: "Checklist not found." };
  if (agreement.phase !== "post_repair" || !agreement.requestId) return { ok: false, error: "This checklist can't be price-edited." };

  const req = await getRequestById(agreement.requestId);
  if (!req) return { ok: false, error: "Request not found." };
  // Pickup & Delivery jobs are repaired and priced right on their own
  // Pickup & Delivery page, so an admin with that section's access can
  // correct the price there without also needing the separate "edit repair
  // price" flag; every other job still needs canEditRepairPrice.
  const canEdit = canEditRepairPrice(user) || (req.fulfillmentMode === "pickup_delivery" && canManagePickupDelivery(user));
  if (!canEdit) return { ok: false, error: "You don't have access to edit this." };
  const hidden = req.fulfillmentMode === "pickup_delivery" ? isPickupDeliveryJobHidden(user, req) : isBranchHidden(user, req.queueBranchId);
  if (hidden) return { ok: false, error: "You don't have access to this request." };

  const cost = Math.max(0, Number(str(formData, "cost")) || 0);
  const laborCost = requestServiceFee(req, await isFirstHomeServiceBookingInGroup(req));
  const partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);

  await query("update service_agreements set cost=$1, labor_cost=$2, parts_cost=$3 where id=$4", [cost, laborCost, partsCost, agreementId]);
  await logActivity(
    "home_service_request",
    req.id,
    `${user!.name} edited the repair price/parts cost on ${agreement.reference}`,
    user!.name
  );
  revalidatePath(`/admin/requests/${req.id}`);
  revalidatePath(`/admin/pickup-delivery/${req.id}`);
  revalidatePath("/admin/sales/home-service");
  revalidatePath("/admin/sales/pickup-delivery");
  return { ok: true };
}

// Counterpart to updateAgreementPriceAdmin above for a job that never went
// through the technician's Post-Repair checklist at all (e.g. its status
// was advanced by hand), so there's no service_agreements row yet to edit.
// Creates a minimal post_repair record carrying just the price fields —
// same access rule, same derived Service Fee — so the request's revenue
// split and Sales reports pick it up exactly like a checklist-completed job
// would, without requiring a technician/customer signature it never had.
export type CreateAgreementPriceAdminResult = { ok: true } | { ok: false; error: string };

export async function createAgreementPriceAdmin(
  _prev: CreateAgreementPriceAdminResult | undefined,
  formData: FormData
): Promise<CreateAgreementPriceAdminResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "You don't have access to set this." };

  const requestId = str(formData, "requestId");
  const req = await getRequestById(requestId);
  if (!req) return { ok: false, error: "Request not found." };

  const canEdit = canEditRepairPrice(user) || (req.fulfillmentMode === "pickup_delivery" && canManagePickupDelivery(user));
  if (!canEdit) return { ok: false, error: "You don't have access to set this." };
  const hidden = req.fulfillmentMode === "pickup_delivery" ? isPickupDeliveryJobHidden(user, req) : isBranchHidden(user, req.queueBranchId);
  if (hidden) return { ok: false, error: "You don't have access to this request." };

  const existing = (await getServiceAgreementsForRequest(requestId)).find((a) => a.phase === "post_repair");
  if (existing) return { ok: false, error: "This job already has a repair price on file — edit it instead." };

  const cost = Math.max(0, Number(str(formData, "cost")) || 0);
  const partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);
  const laborCost = requestServiceFee(req, await isFirstHomeServiceBookingInGroup(req));

  const technicians = await getTechnicians();
  const technician = technicians.find((t) => t.id === req.assignedTechnicianId);
  const lookups = await getLookups();
  const brand = lookups.find((l) => l.id === req.deviceBrandId);
  const deviceModels = await query<{ id: string; name: string }>("select id, name from device_models where id=$1", [req.deviceModelId]);
  const deviceLabel = brand ? `${brand.label} ${deviceModels[0]?.name ?? ""}`.trim() : req.deviceOther || "Device";

  const phaseCount = await queryOne<{ n: string }>("select count(*)::int as n from service_agreements where phase='post_repair'");
  const reference = `SA-${new Date().getFullYear()}-${String(Number(phaseCount!.n) + 1).padStart(4, "0")}`;

  await query(
    `insert into service_agreements (request_id, phase, reference, customer_name, device_label, branch_id, technician_id, technician_name, cost, parts_cost, labor_cost)
     values ($1,'post_repair',$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [requestId, reference, req.customerName, deviceLabel, req.branchId, req.assignedTechnicianId, technician?.name ?? "", cost, partsCost, laborCost]
  );
  await logActivity("home_service_request", req.id, `${user.name} recorded a repair price (${reference}) directly — no Post-Repair checklist was on file`, user.name);
  revalidatePath(`/admin/requests/${req.id}`);
  revalidatePath(`/admin/pickup-delivery/${req.id}`);
  revalidatePath("/admin/sales/home-service");
  revalidatePath("/admin/sales/pickup-delivery");
  return { ok: true };
}

// Re-sends the same PDF receipt that was emailed when the Post-Repair
// checklist was completed — for when a customer calls back asking for
// another copy. Reads straight off the already-saved record/agreements
// (both are locked once the job is completed) rather than re-deriving
// anything, so the resend is guaranteed to match what was originally sent.
export async function checkSmsStatus(): Promise<SmsAccountStatus> {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return { ok: false, error: "Owner admin access required." };
  return getAccountStatus();
}

export async function checkEmailStatus(): Promise<EmailAccountStatus> {
  const user = await getCurrentUser();
  if (!user || user.role !== "owner_admin") return { ok: false, error: "Owner admin access required." };
  return getEmailAccountStatus();
}

export type ResendReceiptResult = { ok: true; email: string } | { ok: false; error: string };

export async function resendReceiptEmail(_prev: ResendReceiptResult | undefined, formData: FormData): Promise<ResendReceiptResult> {
  const user = await getCurrentUser();
  if (!user || (user.role !== "owner_admin" && user.role !== "branch_admin" && user.role !== "technician")) {
    return { ok: false, error: "You must be signed in as an admin or the assigned technician." };
  }

  const requestId = str(formData, "requestId") || null;
  const repairRecordId = str(formData, "repairRecordId") || null;
  if (!requestId && !repairRecordId) return { ok: false, error: "Missing target for this receipt." };
  if (user.role === "technician" && !requestId) {
    return { ok: false, error: "Technicians can only resend home service receipts." };
  }

  const agreements = requestId ? await getServiceAgreementsForRequest(requestId) : await getServiceAgreementsForRepairRecord(repairRecordId!);

  if (requestId) {
    const req = await getRequestById(requestId);
    if (!req) return { ok: false, error: "Request not found." };
    if (user.role === "technician" && req.assignedTechnicianId !== user.technicianId) {
      return { ok: false, error: "This job isn't assigned to you." };
    }
    if (!req.email) return { ok: false, error: "No email on file for this customer." };
    const pre = agreements.find((a) => a.requestId === requestId && a.phase === "pre_repair");
    const post = agreements.find((a) => a.requestId === requestId && a.phase === "post_repair");
    if (!post) return { ok: false, error: "The Post-Repair checklist hasn't been completed yet — there's no receipt to resend." };
    const lookups = await getLookups();
    const serviceType = lookups.find((l) => l.id === req.serviceTypeId);

    try {
      await sendRepairReceiptEmail(req.email, {
        customerName: req.customerName,
        reference: req.reference,
        serviceDate: toManilaDateStr(post.completedAt),
        deviceLabel: post.deviceLabel,
        natureOfRepair: [serviceType?.label, req.issueDescription].filter(Boolean).join(" — "),
        warrantyCoverage: post.warrantyCoverage,
        postNotes: post.summaryNotes,
        repairCost: post.cost,
        serviceFee: post.laborCost, // parts/material cost is internal-only, not part of this figure
        technicianName: post.technicianName,
        preItems: pre?.items ?? [],
        postItems: post.items,
        preCustomerSignature: pre?.customerSignatureDataUrl ?? null,
        preTechnicianSignature: pre?.technicianSignatureDataUrl ?? null,
        postCustomerSignature: post.customerSignatureDataUrl,
        postTechnicianSignature: post.technicianSignatureDataUrl,
        receiptPhoto: post.receiptPhotoDataUrl,
        photoLabel: "Photo of Device",
      });
    } catch (err) {
      return { ok: false, error: `Couldn't send the email — ${err instanceof Error ? err.message : "unknown error"}. Please try again.` };
    }

    const now = new Date().toISOString();
    await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, post.id]);
    if (pre) await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, pre.id]);
    await logActivity("home_service_request", requestId, `Receipt resent to ${req.email} by ${user.name}`, user.name);
    revalidatePath(`/admin/requests/${requestId}`);
    revalidatePath(`/technician/requests/${requestId}/checklist`);
    return { ok: true, email: req.email };
  }

  const record = await getRepairRecordById(repairRecordId!);
  if (!record) return { ok: false, error: "Repair record not found." };
  if (!record.email) return { ok: false, error: "No email on file for this customer." };
  const pre = agreements.find((a) => a.repairRecordId === repairRecordId && a.phase === "pre_repair");
  const post = agreements.find((a) => a.repairRecordId === repairRecordId && a.phase === "post_repair");
  if (!post) return { ok: false, error: "The Post-Repair checklist hasn't been completed yet — there's no receipt to resend." };

  try {
    await sendRepairReceiptEmail(record.email, {
      customerName: record.customerName,
      reference: record.reference,
      serviceDate: record.serviceDate,
      deviceLabel: post.deviceLabel,
      natureOfRepair: [record.reportedProblem, record.servicePerformed].filter(Boolean).join(" — "),
      warrantyCoverage: post.warrantyCoverage,
      postNotes: post.summaryNotes,
      repairCost: record.cost,
      serviceFee: record.laborCost,
      technicianName: post.technicianName,
      preItems: pre?.items ?? [],
      postItems: post.items,
      preCustomerSignature: pre?.customerSignatureDataUrl ?? null,
      preTechnicianSignature: pre?.technicianSignatureDataUrl ?? null,
      postCustomerSignature: post.customerSignatureDataUrl,
      postTechnicianSignature: post.technicianSignatureDataUrl,
      receiptPhoto: post.receiptPhotoDataUrl,
    });
  } catch (err) {
    return { ok: false, error: `Couldn't send the email — ${err instanceof Error ? err.message : "unknown error"}. Please try again.` };
  }

  const now = new Date().toISOString();
  await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, post.id]);
  if (pre) await query("update service_agreements set sent_to_customer_at=$1 where id=$2", [now, pre.id]);
  if (record.customerId) {
    await logActivity("customer", record.customerId, `Receipt for ${record.reference} resent to ${record.email} by ${user.name}`, user.name);
  }
  revalidatePath(`/admin/pos/${repairRecordId}`);
  return { ok: true, email: record.email };
}

export async function markNotificationRead(formData: FormData) {
  const user = await requireRole("owner_admin", "branch_admin");
  if (!user) return;
  const id = str(formData, "id");
  // Only a notification this admin could actually see gets marked — same
  // scoping the list itself applies — so a branch admin posting an id they
  // don't otherwise see (not rendered as a button for them) can't silently
  // clear it for whoever's queue it actually belongs to.
  const n = (await getNotifications()).find((x) => x.id === id);
  if (!n || !isNotificationVisible(user, n)) return;
  await query("update notifications set read_at = now() where id=$1", [id]);
  revalidatePath("/admin/notifications");
  revalidatePath("/admin");
}

export async function markAllNotificationsRead() {
  const user = await requireRole("owner_admin", "branch_admin");
  if (!user) return;
  // Scoped to this admin's own visible notifications — marking a queue/
  // branch/section they can't see as read would hide it from whichever
  // admin it actually belongs to, without them ever having seen it.
  const ids = (await getNotifications()).filter((n) => !n.readAt && isNotificationVisible(user, n)).map((n) => n.id);
  if (ids.length > 0) await query("update notifications set read_at = now() where id = any($1)", [ids]);
  revalidatePath("/admin/notifications");
  revalidatePath("/admin");
}

// ---------- Manual Checklist & Receipt ----------
// A standalone repair ticket (ManualRepairRecord) for a customer with no
// online booking or POS sale yet, with its own Pre/Post-Repair checklist
// pair (ManualChecklist) — see their own comments in types.ts. Mirrors
// createRepairRecordDraft + submitChecklist's repairRecord branch, minus
// pricing/CRM linking. Available to owner_admin/branch_admin always, and to
// a technician only when canManageManualChecklists(user) is true (Settings
// > Staff Accounts) — and then only for tickets that technician created.

function canEditManualRecord(user: User | null, record: Pick<ManualRepairRecord, "branchId" | "createdByUserId">) {
  if (!canManageManualChecklists(user)) return false;
  if (user!.role === "technician") return record.createdByUserId === user!.id;
  return !isBranchHidden(user, record.branchId);
}

export type CreateManualRepairRecordResult = { ok: true; recordId: string; reference: string } | { ok: false; error: string };

export async function createManualRepairRecord(
  _prev: CreateManualRepairRecordResult | undefined,
  formData: FormData
): Promise<CreateManualRepairRecordResult> {
  const user = await getCurrentUser();
  if (!canManageManualChecklists(user)) return { ok: false, error: "You don't have access to Manual Checklist & Receipt." };

  const customerName = str(formData, "customerName");
  const customerPhone = str(formData, "customerPhone");
  const customerEmail = str(formData, "customerEmail");
  const deviceLabel = str(formData, "deviceLabel");
  const issueDescription = str(formData, "issueDescription");
  const branchId = str(formData, "branchId") || null;
  const summaryNotes = str(formData, "summaryNotes");
  if (!customerName || !deviceLabel) return { ok: false, error: "Customer name and device are required." };

  const items: ChecklistItem[] = CHECKLIST_TEMPLATE.map((t) => {
    const result = str(formData, `result_${t.key}`) as ChecklistResult;
    return {
      ...t,
      result: result === "pass" || result === "fail" || result === "na" ? result : null,
      notes: str(formData, `notes_${t.key}`),
    };
  });
  if (items.some((i) => !i.result)) {
    return { ok: false, error: "Please mark every checklist item as Pass, Fail, or N/A." };
  }

  const customerSignatureDataUrl = str(formData, "customerSignature");
  if (!customerSignatureDataUrl.startsWith("data:image/")) return { ok: false, error: "Customer signature is required." };
  const staffSignatureDataUrl = str(formData, "staffSignature");
  if (!staffSignatureDataUrl.startsWith("data:image/")) return { ok: false, error: "Staff signature is required." };

  // Same max-based + retry-on-collision reference pattern used for
  // walkin_requests/repair_records — a plain count(*) undercounts once any
  // row has ever been deleted, causing later inserts to collide.
  const year = new Date().getFullYear();
  let reference = "";
  let record: { id: string } | null = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const max = await queryOne<{ n: number }>(
      "select coalesce(max(split_part(reference, '-', 3)::int), 0)::int as n from manual_repair_records where reference like $1",
      [`MC-${year}-%`]
    );
    reference = `MC-${year}-${String((max?.n ?? 0) + 1).padStart(4, "0")}`;
    try {
      record = await queryOne<{ id: string }>(
        `insert into manual_repair_records
           (reference, branch_id, created_by_user_id, created_by_name, customer_name, customer_phone, customer_email, device_label, issue_description)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
        [reference, branchId, user!.id, user!.name, customerName, customerPhone, customerEmail, deviceLabel, issueDescription]
      );
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "23505" && attempt < 5) continue;
      throw err;
    }
  }

  await query(
    `insert into manual_checklists (manual_record_id, phase, items, summary_notes, technician_name, customer_signature_data_url, staff_signature_data_url, completed_at)
     values ($1,'pre_repair',$2,$3,$4,$5,$6,now())`,
    [record!.id, JSON.stringify(items), summaryNotes, user!.name, customerSignatureDataUrl, staffSignatureDataUrl]
  );

  await logActivity("manual_checklist", record!.id, `Manual repair ticket ${reference} created by ${user!.name}`, user!.name);
  revalidatePath("/admin/manual-checklists");
  revalidatePath("/technician/manual-checklists");
  return { ok: true, recordId: record!.id, reference };
}

export type SubmitManualChecklistResult = { ok: true; phase: ChecklistPhase } | { ok: false; error: string };

export async function submitManualChecklist(
  _prev: SubmitManualChecklistResult | undefined,
  formData: FormData
): Promise<SubmitManualChecklistResult> {
  const user = await getCurrentUser();
  if (!canManageManualChecklists(user)) return { ok: false, error: "You don't have access to Manual Checklist & Receipt." };

  const manualRecordId = str(formData, "manualRecordId");
  const phase = str(formData, "phase") as ChecklistPhase;
  if (phase !== "pre_repair" && phase !== "post_repair") return { ok: false, error: "Invalid checklist phase." };

  const record = await getManualRepairRecordById(manualRecordId);
  if (!record || record.deletedAt) return { ok: false, error: "Ticket not found." };
  if (!canEditManualRecord(user, record)) return { ok: false, error: "You don't have access to this ticket." };

  const checklists = await getManualChecklistsForRecord(manualRecordId);
  if (checklists.some((c) => c.phase === phase)) return { ok: false, error: "This checklist has already been completed." };
  const preChecklist = checklists.find((c) => c.phase === "pre_repair");
  if (phase === "post_repair" && !preChecklist) return { ok: false, error: "Complete the pre-repair checklist first." };

  const items: ChecklistItem[] = CHECKLIST_TEMPLATE.map((t) => {
    const result = str(formData, `result_${t.key}`) as ChecklistResult;
    return { ...t, result: result === "pass" || result === "fail" || result === "na" ? result : null, notes: str(formData, `notes_${t.key}`) };
  });
  if (items.some((i) => !i.result)) return { ok: false, error: "Please mark every checklist item as Pass, Fail, or N/A." };

  const summaryNotes = str(formData, "summaryNotes");
  const customerSignatureDataUrl = str(formData, "customerSignature");
  if (!customerSignatureDataUrl.startsWith("data:image/")) return { ok: false, error: "Customer signature is required." };
  const staffSignatureDataUrl = str(formData, "staffSignature");
  if (!staffSignatureDataUrl.startsWith("data:image/")) return { ok: false, error: "Staff signature is required." };

  let agreedToTerms = false;
  let warrantyCoverage = "";
  let receiptPhotoDataUrl: string | null = null;
  let cost = 0;
  let partsCost = 0;
  let laborCost = 0;
  let otherExpenses = 0;
  if (phase === "post_repair") {
    agreedToTerms = formData.has("agreedToTerms");
    if (!agreedToTerms) return { ok: false, error: "The customer must acknowledge the terms and conditions." };
    warrantyCoverage = str(formData, "warrantyCoverage");
    if (!warrantyCoverage) return { ok: false, error: "Warranty coverage is required." };
    const photo = str(formData, "receiptPhotoDataUrl");
    receiptPhotoDataUrl = photo.startsWith("data:image/") ? photo : null;
    cost = Math.max(0, Number(str(formData, "cost")) || 0);
    partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);
    laborCost = Math.max(0, Number(str(formData, "laborCost")) || 0);
    otherExpenses = Math.max(0, Number(str(formData, "otherExpenses")) || 0);
  }

  const created = await queryOne<{ id: string }>(
    `insert into manual_checklists
       (manual_record_id, phase, items, summary_notes, agreed_to_terms, warranty_coverage, cost, parts_cost, labor_cost, other_expenses, technician_name, receipt_photo_data_url, customer_signature_data_url, staff_signature_data_url, completed_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now()) returning id`,
    [manualRecordId, phase, JSON.stringify(items), summaryNotes, agreedToTerms, warrantyCoverage, cost, partsCost, laborCost, otherExpenses, user!.name, receiptPhotoDataUrl, customerSignatureDataUrl, staffSignatureDataUrl]
  );

  const actorName = user!.name;
  if (phase === "post_repair") {
    await logActivity("manual_checklist", record.id, `Manual repair ticket ${record.reference} post-repair checklist completed by ${actorName}.`, actorName);

    // See the matching comment in submitChecklist above — the receipt
    // PDF/email is the slow, network-dependent part, deferred so a
    // technician's spotty mobile connection only has to hold up for the
    // (already-done, above) checklist save, not this too.
    waitUntil(
      (async () => {
        let emailNote = "no email on file — receipt not emailed";
        if (record.customerEmail) {
          try {
            // Deliberately reuses sendRepairReceiptEmail/generateRepairReceiptPdf —
            // the exact same invoice a normal Home Service/POS booking produces
            // once completed, not a lookalike template. See
            // lib/receiptPdf.ts's note above generateQuotationPdf.
            await sendRepairReceiptEmail(record.customerEmail, {
              customerName: record.customerName,
              reference: record.reference,
              serviceDate: todayDateStr(),
              deviceLabel: record.deviceLabel,
              natureOfRepair: record.issueDescription,
              warrantyCoverage,
              postNotes: summaryNotes,
              repairCost: cost,
              serviceFee: laborCost, // parts/material cost and other expenses are internal-only, never included here
              technicianName: actorName,
              preItems: preChecklist?.items ?? [],
              postItems: items,
              preCustomerSignature: preChecklist?.customerSignatureDataUrl ?? null,
              preTechnicianSignature: preChecklist?.staffSignatureDataUrl ?? null,
              postCustomerSignature: customerSignatureDataUrl,
              postTechnicianSignature: staffSignatureDataUrl,
              receiptPhoto: receiptPhotoDataUrl,
            });
            await query("update manual_checklists set sent_to_customer_at=now() where id=$1", [created!.id]);
            emailNote = `receipt emailed to ${record.customerEmail}`;
          } catch (err) {
            emailNote = `receipt email failed to send to ${record.customerEmail} (${err instanceof Error ? err.message : "unknown error"})`;
          }
          await logActivity("manual_checklist", record.id, `Manual repair ticket ${record.reference} receipt — ${emailNote}`, actorName);
        }
      })()
    );
  } else {
    await logActivity("manual_checklist", record.id, `Manual repair ticket ${record.reference} pre-repair checklist completed by ${actorName}`, actorName);
  }

  revalidatePath("/admin/manual-checklists");
  revalidatePath(`/admin/manual-checklists/${manualRecordId}`);
  revalidatePath("/technician/manual-checklists");
  revalidatePath(`/technician/manual-checklists/${manualRecordId}`);
  return { ok: true, phase };
}

export async function deleteManualChecklist(formData: FormData) {
  const user = await getCurrentUser();
  if (!user || (user.role !== "owner_admin" && user.role !== "branch_admin")) return;
  const id = str(formData, "id");
  const record = await getManualRepairRecordById(id);
  if (!record || isBranchHidden(user, record.branchId)) return;
  await query("update manual_repair_records set deleted_at=now() where id=$1", [id]);
  await logActivity("manual_checklist", id, `Manual repair ticket ${record.reference} deleted by ${user.name}`, user.name);
  revalidatePath("/admin/manual-checklists");
}

// Edits a manual repair ticket's customer/device/branch info, and — once
// its Post-Repair checklist exists — also its warranty coverage, notes, and
// price/cost fields, so a mistake found after completion isn't stuck.
// Mirrors updateRepairRecordDetails: stays editable anytime the ticket
// isn't deleted, and never auto-resends the receipt on its own — use
// resendManualChecklistReceiptEmail for that.
export async function updateManualRecordDetails(formData: FormData) {
  const user = await getCurrentUser();
  const id = str(formData, "id");
  const record = await getManualRepairRecordById(id);
  if (!record || record.deletedAt) return;
  if (!canEditManualRecord(user, record)) return;

  const customerName = str(formData, "customerName");
  const deviceLabel = str(formData, "deviceLabel");
  if (!customerName || !deviceLabel) return;
  const customerPhone = str(formData, "customerPhone");
  const customerEmail = str(formData, "customerEmail");
  const issueDescription = str(formData, "issueDescription");
  const branchId = str(formData, "branchId") || null;

  await query(
    "update manual_repair_records set customer_name=$1, customer_phone=$2, customer_email=$3, device_label=$4, branch_id=$5, issue_description=$6 where id=$7",
    [customerName, customerPhone, customerEmail, deviceLabel, branchId, issueDescription, id]
  );

  if (formData.has("warrantyCoverage")) {
    const post = (await getManualChecklists()).find((c) => c.manualRecordId === id && c.phase === "post_repair");
    if (post) {
      const warrantyCoverage = str(formData, "warrantyCoverage");
      const summaryNotes = str(formData, "summaryNotes");
      const cost = Math.max(0, Number(str(formData, "cost")) || 0);
      const partsCost = Math.max(0, Number(str(formData, "partsCost")) || 0);
      const laborCost = Math.max(0, Number(str(formData, "laborCost")) || 0);
      const otherExpenses = Math.max(0, Number(str(formData, "otherExpenses")) || 0);
      await query(
        "update manual_checklists set warranty_coverage=$1, summary_notes=$2, cost=$3, parts_cost=$4, labor_cost=$5, other_expenses=$6 where id=$7",
        [warrantyCoverage, summaryNotes, cost, partsCost, laborCost, otherExpenses, post.id]
      );
    }
  }

  await logActivity("manual_checklist", id, `Manual repair ticket ${record.reference} details updated by ${user!.name}`, user!.name);
  revalidatePath("/admin/manual-checklists");
  revalidatePath(`/admin/manual-checklists/${id}`);
  revalidatePath("/technician/manual-checklists");
  revalidatePath(`/technician/manual-checklists/${id}`);
}

// Re-sends the same PDF receipt that was emailed when the Post-Repair
// checklist was completed — for when a customer calls back asking for
// another copy, or after fixing a detail via updateManualRecordDetails.
export type ResendManualChecklistReceiptResult = { ok: true; email: string } | { ok: false; error: string };

export async function resendManualChecklistReceiptEmail(
  _prev: ResendManualChecklistReceiptResult | undefined,
  formData: FormData
): Promise<ResendManualChecklistReceiptResult> {
  const user = await getCurrentUser();
  const manualRecordId = str(formData, "manualRecordId");
  const record = await getManualRepairRecordById(manualRecordId);
  if (!record || record.deletedAt) return { ok: false, error: "Ticket not found." };
  if (!canEditManualRecord(user, record)) return { ok: false, error: "You don't have access to this ticket." };
  if (!record.customerEmail) return { ok: false, error: "No email on file for this customer." };

  const checklists = await getManualChecklistsForRecord(manualRecordId);
  const pre = checklists.find((c) => c.phase === "pre_repair");
  const post = checklists.find((c) => c.phase === "post_repair");
  if (!post) return { ok: false, error: "The Post-Repair checklist hasn't been completed yet — there's no receipt to resend." };

  try {
    await sendRepairReceiptEmail(record.customerEmail, {
      customerName: record.customerName,
      reference: record.reference,
      serviceDate: toManilaDateStr(post.completedAt ?? record.createdAt),
      deviceLabel: record.deviceLabel,
      natureOfRepair: record.issueDescription,
      warrantyCoverage: post.warrantyCoverage,
      postNotes: post.summaryNotes,
      repairCost: post.cost,
      serviceFee: post.laborCost, // parts/material cost and other expenses are internal-only, never included here
      technicianName: post.technicianName || record.createdByName,
      preItems: pre?.items ?? [],
      postItems: post.items,
      preCustomerSignature: pre?.customerSignatureDataUrl ?? null,
      preTechnicianSignature: pre?.staffSignatureDataUrl ?? null,
      postCustomerSignature: post.customerSignatureDataUrl,
      postTechnicianSignature: post.staffSignatureDataUrl,
      receiptPhoto: post.receiptPhotoDataUrl,
    });
  } catch (err) {
    return { ok: false, error: `Couldn't send the email — ${err instanceof Error ? err.message : "unknown error"}. Please try again.` };
  }

  await query("update manual_checklists set sent_to_customer_at=now() where id=$1", [post.id]);
  await logActivity("manual_checklist", record.id, `Receipt for ${record.reference} resent to ${record.customerEmail} by ${user!.name}`, user!.name);
  revalidatePath(`/admin/manual-checklists/${manualRecordId}`);
  revalidatePath(`/technician/manual-checklists/${manualRecordId}`);
  return { ok: true, email: record.customerEmail };
}

// ---------- Web Push subscriptions ----------
// Called directly from PushSubscribe.tsx (not a <form>), so these take
// plain arguments rather than FormData.

export async function savePushSubscription(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }) {
  const user = await getCurrentUser();
  if (!user) return;
  await query(
    `insert into push_subscriptions (user_id, endpoint, p256dh, auth) values ($1,$2,$3,$4)
     on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`,
    [user.id, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
  );
}

export async function removePushSubscription(endpoint: string) {
  const user = await getCurrentUser();
  if (!user) return;
  await query("delete from push_subscriptions where endpoint=$1 and user_id=$2", [endpoint, user.id]);
}

// ---------- FCM device tokens (native staff apps) ----------
// Web Push above doesn't reach the Capacitor-wrapped Admin app (and later
// Technician/Rider), so those register an FCM token here instead — see
// components/StaffPushNotificationRegistrar.tsx.
export async function registerStaffPushToken(token: string) {
  const user = await getCurrentUser();
  if (!user) return;
  await saveStaffPushToken(user.id, token);
}
