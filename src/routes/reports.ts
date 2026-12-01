// Team performance report and CSV exports, scoped like every other report:
// managers see the people they verify, admins everyone who logs time.
import type { Response } from "express";
import { Router } from "express";
import { z } from "zod";
import { currentUser } from "../auth.js";
import { prisma } from "../db.js";
import { STATUSES, objectId } from "../domain.js";
import { badRequest, forbidden } from "../errors.js";
import { recordAudit } from "../services/audit.js";
import { LEAVE_LABEL, type LeaveType } from "../services/calendar.js";
import { ISO_DATE, daysBetween } from "../services/dates.js";
import { teamPerformance } from "../services/performance.js";
import { projectReport } from "../services/projectReport.js";
import { teamMemberIds } from "../services/scope.js";
import { reportScope } from "../services/summaries.js";

export const reportsRouter = Router();

const rangeSchema = z
  .object({ from: z.string().regex(ISO_DATE), to: z.string().regex(ISO_DATE), userId: objectId.optional() })
  .refine((q) => q.to >= q.from, { message: "The end date must be on or after the start date." });

function parseRange(query: unknown) {
  const q = rangeSchema.parse(query);
  if (daysBetween(q.from, q.to) > 366) throw badRequest("Reports cover up to one year at a time.");
  return q;
}

reportsRouter.get("/reports/team", async (req, res) => {
  const user = currentUser(req);
  if (user.role === "EMPLOYEE") throw forbidden();
  const q = parseRange(req.query);
  res.json(await teamPerformance(user, q.from, q.to, q.userId));
});

// ---- CSV -----------------------------------------------------------------------

/** One CSV cell. Cells that a spreadsheet would run as a formula are prefixed with a quote. */
function cell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sendCsv(res: Response, fileName: string, header: string[], rows: unknown[][]) {
  const body = [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n");
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${fileName}"`,
  });
  // The byte-order mark makes Excel read the file as UTF-8.
  res.send(`﻿${body}\r\n`);
}

const h = (m: number) => Math.round((m / 60) * 100) / 100;
const percent = (n: number | null) => (n === null ? "" : Math.round(n * 100));
const RATING_LABEL = { STRONG: "Strong", ON_TRACK: "On track", NEEDS_ATTENTION: "Needs attention", NO_DATA: "No data" } as const;

reportsRouter.get("/reports/team.csv", async (req, res) => {
  const user = currentUser(req);
  if (user.role === "EMPLOYEE") throw forbidden();
  const q = parseRange(req.query);
  const report = await teamPerformance(user, q.from, q.to, q.userId);
  await recordAudit({ actorId: user.id, action: "REPORT_EXPORT", entityType: "Report", entityId: "team", changes: { from: q.from, to: q.to, rows: report.people.length } });
  sendCsv(
    res,
    `rnxa-team-performance_${q.from}_to_${q.to}.csv`,
    [
      "Person", "Email", "Role", "Verified by", "Rating", "Score",
      "Expected hours", "Logged hours", "Hours vs expected %", "Verified hours", "Waiting hours", "Draft hours",
      "Days with no time", "Short days", "Leave days",
      "Entries", "Submitted", "On time", "Late", "Overdue drafts", "Avg days to submit", "On time %",
      "Sent back", "Rejected", "Clean entries %", "Top project", "Reasons",
    ],
    report.people.map((p) => [
      p.user.name, p.user.email, p.user.role, p.verifier?.name ?? "Any admin", RATING_LABEL[p.rating], p.score ?? "",
      h(p.expectedMinutes), h(p.loggedMinutes), percent(p.utilization), h(p.verifiedMinutes), h(p.waitingMinutes), h(p.draftMinutes),
      p.emptyDays, p.shortDays, p.leaveDays,
      p.entries, p.submitted, p.onTime, p.late, p.overdueDrafts, p.avgSubmitDelayDays ?? "", percent(p.timeliness),
      p.sentBack, p.rejected, percent(p.quality), p.byProject[0]?.label ?? "", p.reasons.join("; "),
    ]),
  );
});

/** Every entry in the range (with the usual report filters), one row each. */
reportsRouter.get("/reports/entries.csv", async (req, res) => {
  const user = currentUser(req);
  const q = rangeSchema
    .and(z.object({ projectId: objectId.optional(), phaseId: objectId.optional(), status: z.enum(STATUSES).optional() }))
    .parse(req.query);
  if (daysBetween(q.from, q.to) > 366) throw badRequest("Reports cover up to one year at a time.");
  const entries = await prisma.timesheetEntry.findMany({
    where: {
      AND: [
        await reportScope(user),
        { workDate: { gte: q.from, lte: q.to } },
        q.userId ? { userId: q.userId } : {},
        q.projectId ? { projectId: q.projectId } : {},
        q.phaseId ? { phaseId: q.phaseId } : {},
        q.status ? { status: q.status } : {},
      ],
    },
    include: {
      user: { select: { name: true, email: true } },
      project: { select: { code: true, name: true } },
      phase: { select: { name: true } },
      reviewer: { select: { name: true } },
      _count: { select: { attachments: true } },
    },
    orderBy: [{ workDate: "asc" }, { startTime: "asc" }],
    take: 20000,
  });
  await recordAudit({ actorId: user.id, action: "REPORT_EXPORT", entityType: "Report", entityId: "entries", changes: { from: q.from, to: q.to, rows: entries.length } });
  sendCsv(
    res,
    `rnxa-timesheet-entries_${q.from}_to_${q.to}.csv`,
    ["Date", "Person", "Email", "Project", "Project name", "Phase", "From", "To", "Hours", "Status", "Verified by", "Verified automatically", "Submitted at", "Files", "Description"],
    entries.map((e) => [
      e.workDate, e.user.name, e.user.email, e.project.code, e.project.name, e.phase?.name ?? "", e.startTime ?? "", e.endTime ?? "",
      h(e.minutes), e.status, e.status === "APPROVED" ? (e.autoVerified ? "" : (e.reviewer?.name ?? "")) : "", e.autoVerified ? "Yes" : "",
      e.submittedAt?.toISOString() ?? "", e._count.attachments, e.description,
    ]),
  );
});

/** Approved and pending leave in the range, for people in scope. */
reportsRouter.get("/reports/leave.csv", async (req, res) => {
  const user = currentUser(req);
  const q = parseRange(req.query);
  const team = user.role === "EMPLOYEE" ? [] : await teamMemberIds(user);
  const people = team === null ? null : [...team, user.id];
  const leave = await prisma.leaveRequest.findMany({
    where: {
      AND: [
        people === null ? {} : { userId: { in: people } },
        q.userId ? { userId: q.userId } : {},
        { startDate: { lte: q.to }, endDate: { gte: q.from }, status: { in: ["APPROVED", "PENDING"] } },
      ],
    },
    include: { user: { select: { name: true, email: true } }, approver: { select: { name: true } } },
    orderBy: { startDate: "asc" },
  });
  sendCsv(
    res,
    `rnxa-leave_${q.from}_to_${q.to}.csv`,
    ["Person", "Email", "Type", "From", "To", "Half day", "Working days", "Status", "Decided by", "Reason"],
    leave.map((l) => [l.user.name, l.user.email, LEAVE_LABEL[l.type as LeaveType], l.startDate, l.endDate, l.halfDay ? "Yes" : "", l.days, l.status, l.approver?.name ?? "", l.reason]),
  );
});

// ---- Project-wise ----------------------------------------------------------------

const projectQuery = (query: unknown) => {
  const q = parseRange(query);
  return { ...q, projectId: objectId.optional().parse((query as Record<string, unknown>).projectId || undefined) };
};

reportsRouter.get("/reports/projects", async (req, res) => {
  const user = currentUser(req);
  const q = projectQuery(req.query);
  res.json(await projectReport(user, q.from, q.to, q.projectId));
});

/** One row per project and phase, with hours by status and who worked on it. */
reportsRouter.get("/reports/projects.csv", async (req, res) => {
  const user = currentUser(req);
  const q = projectQuery(req.query);
  const report = await projectReport(user, q.from, q.to, q.projectId);
  await recordAudit({ actorId: user.id, action: "REPORT_EXPORT", entityType: "Report", entityId: "projects", changes: { from: q.from, to: q.to, rows: report.projects.length } });
  const rows: unknown[][] = [];
  for (const p of report.projects) {
    const people = p.people.map((u) => `${u.name} (${h(u.minutes)}h)`).join("; ");
    rows.push([p.code, p.name, p.client ?? "Internal", "All phases", h(p.minutes), h(p.verifiedMinutes), h(p.waitingMinutes), h(p.draftMinutes), p.entries, p.people.length, p.startDate ?? "", p.endDate ?? "", p.lastActivity ?? "", people]);
    for (const ph of p.phases) {
      rows.push([p.code, p.name, p.client ?? "Internal", ph.name, h(ph.minutes), h(ph.verifiedMinutes), h(ph.waitingMinutes), h(ph.draftMinutes), "", "", "", "", "", ""]);
    }
  }
  sendCsv(
    res,
    `rnxa-projects_${q.from}_to_${q.to}.csv`,
    ["Project", "Project name", "Client", "Phase", "Hours", "Verified hours", "Waiting hours", "Draft hours", "Entries", "People", "Project start", "Project end", "Last activity", "Hours by person"],
    rows,
  );
});

/** Timesheet grid: one row per project and person, a column per day (or week for long periods). */
reportsRouter.get("/reports/project-timesheet.csv", async (req, res) => {
  const user = currentUser(req);
  const q = projectQuery(req.query);
  const report = await projectReport(user, q.from, q.to, q.projectId);
  await recordAudit({ actorId: user.id, action: "REPORT_EXPORT", entityType: "Report", entityId: "project-timesheet", changes: { from: q.from, to: q.to, rows: report.projects.length } });
  const cols = report.columns.map((c) => (report.unit === "day" ? c.key : `Week of ${c.from}`));
  const rows: unknown[][] = [];
  for (const p of report.projects) {
    for (const u of p.people) {
      rows.push([p.code, p.name, u.name, ...report.columns.map((c) => (u.cells[c.key] ? h(u.cells[c.key]) : "")), h(u.minutes), h(u.verifiedMinutes)]);
    }
    rows.push([p.code, p.name, "Project total", ...report.columns.map((c) => (p.cells[c.key] ? h(p.cells[c.key]) : "")), h(p.minutes), h(p.verifiedMinutes)]);
  }
  const name = q.projectId && report.projects[0] ? `rnxa-timesheet-${report.projects[0].code}` : "rnxa-project-timesheets";
  sendCsv(res, `${name}_${q.from}_to_${q.to}.csv`, ["Project", "Project name", "Person", ...cols, "Total hours", "Verified hours"], rows);
});
