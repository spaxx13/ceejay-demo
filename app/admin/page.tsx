import Link from "next/link";
import {
  getRequests,
  getTechnicians,
  getLeads,
  getCustomers,
  getLookups,
  getRepairRecords,
  getServiceAgreements,
  getRepairRecordStatus,
  getExpenses,
  getWalkInRequests,
  getBranches,
  getTodayCheckIn,
  technicianSharePercent,
  canonicalTechnicianName,
  homeServiceSalesByTechnician,
  sumHomeServiceSales,
  homeServiceBusinessExpenses,
  canManageHomeServiceRequests,
  requestAdminPath,
  canViewAllBranchSales,
  canViewBranchSales,
  isBranchHidden,
  agreementBranchId,
} from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import StatusBadge from "@/components/StatusBadge";
import SalesTrendChart from "@/components/SalesTrendChart";
import CheckInWidget from "@/components/CheckInWidget";
import { formatDateTime, todayDateStr } from "@/lib/format";

const peso = (n: number) => `₱${Math.round(n).toLocaleString()}`;

export default async function AdminDashboard() {
  const [user, allRequests, technicians, leads, customers, lookups, repairRecords, agreements, expenses, allWalkIns, branches] = await Promise.all([
    getCurrentUser(),
    getRequests(),
    getTechnicians(),
    getLeads(),
    getCustomers(),
    getLookups(),
    getRepairRecords(),
    getServiceAgreements(),
    getExpenses(),
    getWalkInRequests(),
    getBranches(),
  ]);
  const isBranchAdmin = user?.role === "branch_admin";
  const myBranches = isBranchAdmin
    ? branches.filter((b) => b.active && (user!.assignedBranchIds.length === 0 || user!.assignedBranchIds.includes(b.id)))
    : [];
  const todayCheckIn = isBranchAdmin && user ? await getTodayCheckIn(user.id) : null;
  // Same queue scoping as Admin > Requests — a branch admin assigned to only
  // one queue's backend branch never sees the other queue's totals here.
  const requests = allRequests.filter((r) => !isBranchHidden(user, r.queueBranchId));
  const totalRequests = requests.length;
  const statuses = lookups.filter((l) => l.kind === "request_status");
  // A request still awaiting the customer's confirmation-email click isn't
  // actually assignable yet, so it shouldn't inflate this count — matches
  // "Unassigned" excluding it on Admin > Requests too.
  const pendingConfirmationStatusId = statuses.find((s) => s.label === "Pending Confirmation")?.id;
  const unassigned = requests.filter((r) => !r.assignedTechnicianId && r.statusId !== pendingConfirmationStatusId);
  const activeTechs = technicians.filter((t) => t.active).length;
  const totalLeads = leads.length;
  const totalCustomers = customers.length;

  // Same branch scoping as Admin > Walk-In Registrations.
  const walkIns = allWalkIns.filter((r) => !isBranchHidden(user, r.branchId));
  const walkInStatuses = lookups.filter((l) => l.kind === "walkin_status");
  const pendingVisitStatusId = walkInStatuses.find((s) => s.label === "Pending Visit")?.id;
  const pendingWalkIns = walkIns.filter((r) => r.statusId === pendingVisitStatusId);

  const today = todayDateStr();
  // Scoped to this account's own branch(es) — same scoping posSales uses
  // below for the trend chart, so a branch-restricted admin's "Today's
  // Repairs"/"Today's Total" can't include another branch's jobs.
  const todayRecords = repairRecords.filter((r) => r.serviceDate === today && !isBranchHidden(user, r.branchId));
  const todayPosTotal = todayRecords.filter((r) => !r.cancelled).reduce((sum, r) => sum + r.cost, 0);
  const pendingTickets = repairRecords.filter((r) => getRepairRecordStatus(r, agreements) === "pending").length;

  // Business Share (Net), today, all branches combined — same waterfall
  // (and same "spread every Net Profit expense across the pool via one
  // blended scale factor" approximation for a combined total) as Branch
  // Sales' own "All Branches — Combined" card, just pre-filtered to today
  // instead of a date range, so this can never disagree with that page.
  // Shop-wide (branchId null) expenses always count; a branch-tied one only
  // counts when that branch is visible to this account — same "null or
  // visible" rule homeServiceBusinessExpenses already applies below.
  const todayExpenses = expenses.filter((e) => e.expenseDate === today && (e.branchId === null || !isBranchHidden(user, e.branchId)));
  const homeServiceQueueBranchIds = branches.filter((b) => b.homeServiceQueue !== null).map((b) => b.id);
  const netProfitExpenseTotal = todayExpenses.filter((e) => e.target === "owner_total_sales").reduce((s, e) => s + e.amount, 0);
  // Excludes an expense explicitly tied to a Home Service queue branch —
  // that one is deducted from todayHomeServiceSales.companyShare below
  // instead, never both.
  const businessExpenseTotal = todayExpenses
    .filter((e) => e.target === "owner_final_total_sales" && (e.branchId === null || !homeServiceQueueBranchIds.includes(e.branchId)))
    .reduce((s, e) => s + e.amount, 0);
  const todayTechTotals = new Map<string, { revenue: number; jobCost: number; sharePercent: number }>();
  for (const r of todayRecords.filter((r) => !r.cancelled)) {
    const name = canonicalTechnicianName(r.technicianName, technicians) || "Unassigned";
    if (!todayTechTotals.has(name)) todayTechTotals.set(name, { revenue: 0, jobCost: 0, sharePercent: technicianSharePercent(name, technicians) });
    const t = todayTechTotals.get(name)!;
    t.revenue += r.cost;
    t.jobCost += r.partsCost + r.laborCost + r.otherExpenses;
  }
  let todayNetProfit = 0;
  let todayTechnicianShare = 0;
  for (const t of todayTechTotals.values()) {
    const netProfit = t.revenue - t.jobCost;
    todayNetProfit += netProfit;
    todayTechnicianShare += t.sharePercent >= 100 ? 0 : netProfit * (t.sharePercent / 100);
  }
  const todayNetProfitBeforeSharing = todayNetProfit - netProfitExpenseTotal;
  const todayScale = todayNetProfit !== 0 ? todayNetProfitBeforeSharing / todayNetProfit : 1;
  const todayRemaining = todayNetProfitBeforeSharing - todayTechnicianShare * todayScale;
  const posBusinessShareNetToday = todayRemaining - businessExpenseTotal;

  // Home Service's own 30/70 split (fixed, not per-technician like POS
  // above) — same shared helpers as the Requests page's "Home Service
  // Sales — Today" card and Sales > Home Service, so this figure can't
  // drift from either of those. An "Owner's Final Total Sales" expense
  // logged with Branch = Home Service reduces this share, same as Sales >
  // Home Service and Branch Sales. Both scoped to this account's visible
  // queue branch(es) — unlike homeServiceQueueBranchIds above (line 84),
  // which stays unscoped since it only excludes Home Service expenses from
  // the POS total, a decision that doesn't depend on which queue this
  // admin can see.
  const visibleHomeServiceAgreements = agreements.filter((a) => !isBranchHidden(user, agreementBranchId(a, technicians, homeServiceQueueBranchIds)));
  const visibleHomeServiceQueueBranchIds = homeServiceQueueBranchIds.filter((id) => !isBranchHidden(user, id));
  const todayHomeServiceSales = sumHomeServiceSales(
    homeServiceSalesByTechnician(visibleHomeServiceAgreements, (date) => date === today, allRequests, technicians)
  );
  const todayHomeServiceExpenses = homeServiceBusinessExpenses(expenses, (date) => date === today, visibleHomeServiceQueueBranchIds);
  const businessShareNetToday = posBusinessShareNetToday + todayHomeServiceSales.companyShare - todayHomeServiceExpenses;
  // "Today's Total" combines POS/Walk-In with Home Service so it can't look
  // like ₱0 while Business Share (Net) above it already shows sales — the
  // same Home Service total this account's Business Share figure draws from.
  const todayTotal = todayPosTotal + todayHomeServiceSales.totalAmount;

  const recent = [...requests].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 6);
  const requestsAccess = canManageHomeServiceRequests(user);
  const salesAccess = canViewBranchSales(user);

  // Same source and scoping as Branch/Daily Sales — POS repair records only,
  // excluding cancelled jobs and anything outside this account's branches —
  // so the trend below never disagrees with the Sales pages it summarizes.
  const posSales = repairRecords.filter((r) => !r.cancelled && !isBranchHidden(user, r.branchId));
  const revenueByDate = new Map<string, number>();
  for (const r of posSales) revenueByDate.set(r.serviceDate, (revenueByDate.get(r.serviceDate) ?? 0) + r.cost);

  const trendDays = 14;
  const dateNDaysAgo = (n: number) => {
    const d = new Date();
    d.setDate(d.getDate() - n);
    return d.toISOString().slice(0, 10);
  };
  const trendData = Array.from({ length: trendDays }, (_, i) => {
    const date = dateNDaysAgo(trendDays - 1 - i);
    return { date, label: date.slice(5).replace("-", "/"), value: revenueByDate.get(date) ?? 0 };
  });

  // "Is it ok?" needs a comparison, not just a number — this week's total
  // against the 7 days before it, same bucketing the trend chart uses.
  const sumRange = (fromDaysAgo: number, toDaysAgo: number) => {
    let sum = 0;
    for (let n = fromDaysAgo; n >= toDaysAgo; n--) sum += revenueByDate.get(dateNDaysAgo(n)) ?? 0;
    return sum;
  };
  const thisWeekTotal = sumRange(6, 0);
  const lastWeekTotal = sumRange(13, 7);
  const weekChangePct = lastWeekTotal > 0 ? ((thisWeekTotal - lastWeekTotal) / lastWeekTotal) * 100 : null;

  const stats = [
    { label: "Today's Repairs", value: todayRecords.length, href: "/admin/pos" },
    { label: "Today's Total", value: `₱${todayTotal.toLocaleString()}`, href: "/admin/pos", salesGated: true },
    {
      label: "Home Service Business Share (Net)",
      value: peso(todayHomeServiceSales.companyShare - todayHomeServiceExpenses),
      href: "/admin/sales",
      positive: true,
      businessShareGated: true,
      salesGated: true,
    },
    { label: "Business Share (Net)", value: peso(businessShareNetToday), href: "/admin/sales", positive: true, businessShareGated: true, salesGated: true },
    { label: "Pending Tickets", value: pendingTickets, href: "/admin/pos?status=pending", warn: pendingTickets > 0 },
    { label: "Home Service Requests", value: totalRequests, href: "/admin/requests", requestsGated: true },
    { label: "Unassigned Queue", value: unassigned.length, href: "/admin/requests?unassigned=1", warn: unassigned.length > 0, requestsGated: true },
    { label: "Walk-In Registrations", value: walkIns.length, href: "/admin/walk-ins", requestsGated: true },
    { label: "Pending Visits", value: pendingWalkIns.length, href: "/admin/walk-ins", warn: pendingWalkIns.length > 0, requestsGated: true },
    { label: "Active Technicians", value: activeTechs, href: "/admin/technicians", ownerOnly: true },
    { label: "Leads", value: totalLeads, href: "/admin/crm" },
    { label: "Customers", value: totalCustomers, href: "/admin/crm" },
  ].filter(
    (s) => (!s.requestsGated || requestsAccess) && (!s.businessShareGated || canViewAllBranchSales(user)) && (!s.salesGated || salesAccess)
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-slate-900">Dashboard</h1>
        <p className="mt-1 text-sm text-slate-400">Overview of home service operations.</p>
      </div>

      {isBranchAdmin && <CheckInWidget branches={myBranches} todayCheckIn={todayCheckIn} />}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {stats.map((s) =>
          s.ownerOnly && user?.role !== "owner_admin" ? (
            <div key={s.label} className="card">
              <p className="text-xs text-slate-400">{s.label}</p>
              <p className="mt-1 text-2xl font-bold text-slate-900">{s.value}</p>
            </div>
          ) : (
            <Link key={s.label} href={s.href} className="card block hover:border-blue-300">
              <p className="text-xs text-slate-400">{s.label}</p>
              <p className={`mt-1 text-2xl font-bold ${s.warn ? "text-amber-700" : s.positive ? "text-green-700" : "text-slate-900"}`}>{s.value}</p>
            </Link>
          )
        )}
      </div>

      {user?.role === "owner_admin" && (
        <Link href="/admin/settings" className="card flex items-center justify-between hover:border-blue-300">
          <div>
            <p className="text-sm font-semibold text-slate-800">Settings</p>
            <p className="mt-0.5 text-xs text-slate-400">Branches, Technicians, Catalog, Statuses, and public site content.</p>
          </div>
          <span className="text-sm text-blue-300">Configure →</span>
        </Link>
      )}

      {salesAccess && (
      <div className="card">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Sales Trend — Last 14 Days</h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Bars are POS revenue per day. Dashed line is the 14-day average; the dark line tracks the 3-day trend.
            </p>
          </div>
          <div className="text-right">
            <p className="text-xs text-slate-400">This week vs last week</p>
            {weekChangePct === null ? (
              <p className="text-sm font-semibold text-slate-500">{peso(thisWeekTotal)}</p>
            ) : (
              <p className={`text-sm font-semibold ${weekChangePct >= 0 ? "text-green-700" : "text-red-700"}`}>
                {weekChangePct >= 0 ? "▲" : "▼"} {Math.abs(weekChangePct).toFixed(0)}%{" "}
                <span className="font-normal text-slate-400">({peso(thisWeekTotal)})</span>
              </p>
            )}
          </div>
        </div>
        <SalesTrendChart data={trendData} />
        <Link href="/admin/sales/daily" className="mt-2 inline-block text-xs text-blue-300 hover:underline">
          View full daily breakdown →
        </Link>
      </div>
      )}

      {requestsAccess && (
      <div className="card overflow-x-auto">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-800">Recent Requests</h3>
          <Link href="/admin/requests" className="text-xs text-blue-300 hover:underline">
            View all →
          </Link>
        </div>
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-400">
              <th className="pb-2 pr-3">Reference</th>
              <th className="pb-2 pr-3">Customer</th>
              <th className="pb-2 pr-3">Status</th>
              <th className="pb-2">Submitted</th>
            </tr>
          </thead>
          <tbody>
            {recent.length === 0 && (
              <tr>
                <td colSpan={4} className="py-6 text-center text-slate-400">
                  No requests yet. Submit one from the public form to see it here.
                </td>
              </tr>
            )}
            {recent.map((r) => {
              const status = statuses.find((s) => s.id === r.statusId);
              return (
                <tr key={r.id} className="border-b border-slate-200 last:border-0">
                  <td className="py-2.5 pr-3">
                    <Link href={requestAdminPath(r)} className="font-mono text-xs text-blue-300 hover:underline">
                      {r.reference}
                    </Link>
                  </td>
                  <td className="py-2.5 pr-3 text-slate-800">{r.customerName}</td>
                  <td className="py-2.5 pr-3">{status && <StatusBadge label={status.label} />}</td>
                  <td className="py-2.5 text-slate-500">{formatDateTime(r.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}
    </div>
  );
}
