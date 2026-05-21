import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import { fileURLToPath } from 'url';
import { getFirebaseAdminAuth } from './firebaseAdmin.js';

dotenv.config();

const { Pool } = pg;
const currentModulePath = fileURLToPath(import.meta.url);
const mainModulePath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const isDirectExecution = mainModulePath === currentModulePath;

const app = express();
const port = Number(process.env.PORT || 5001);
const appConfigDir =
  process.env.INFOLIB_CONFIG_DIR ||
  (process.env.APPDATA ? path.join(process.env.APPDATA, 'ph.edu.gendejesus.infolib') : null);
const appConfigPath = appConfigDir ? path.join(appConfigDir, 'db_config.json') : null;

const loadDesktopDatabaseUrl = () => {
  if (!appConfigPath || !fs.existsSync(appConfigPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(appConfigPath, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.database_url === 'string' && parsed.database_url.trim() !== ''
      ? parsed.database_url.trim()
      : null;
  } catch (_error) {
    return null;
  }
};

const resolvedDatabaseUrl =
  process.env.NEON_DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.INFOLIB_DATABASE_URL ||
  loadDesktopDatabaseUrl() ||
  process.env.DATABASE_URL ||
  'postgres://postgres:password@localhost:5432/infolib';

const pool = new Pool({ connectionString: resolvedDatabaseUrl });

app.use(
  cors({
    origin: true,
    credentials: false,
  }),
);
app.use(express.json());

const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

const unauthorized = (message = 'Unauthorized. Please log in.') => {
  const error = new Error(message);
  error.status = 401;
  return error;
};

const forbidden = (message) => {
  const error = new Error(message);
  error.status = 403;
  return error;
};

const trimToNull = (value) => {
  if (typeof value !== 'string') {
    return value ?? null;
  }

  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

const buildSession = ({ username, displayName, idno, email, avatarUrl, roles, permissions }) => ({
  user: {
    username,
    displayName,
    idno: idno ?? null,
    email: email ?? null,
    avatarUrl: avatarUrl ?? null,
    primaryRole: pickPrimaryRole(roles),
    roles,
  },
  permissions,
  expiresAt: Date.now() + 8 * 60 * 60 * 1000,
});

const pickPrimaryRole = (roles) => {
  if (roles.includes('Admin')) {
    return 'Admin';
  }

  if (roles.includes('Librarian')) {
    return 'Librarian';
  }

  return roles[0] || 'Patron';
};

const requirePermission = (permission) => (req, _res, next) => {
  if (!req.session) {
    next(unauthorized());
    return;
  }

  if (!req.session.permissions.includes(permission)) {
    next(forbidden(`Missing permission: ${permission}`));
    return;
  }

  next();
};

const resolveFirebaseSession = async (idToken) => {
  let firebaseAuth;
  try {
    firebaseAuth = await getFirebaseAdminAuth();
  } catch (error) {
    error.status = 500;
    throw error;
  }

  let decodedToken;
  try {
    decodedToken = await firebaseAuth.verifyIdToken(idToken);
  } catch (_error) {
    throw unauthorized('Firebase token verification failed.');
  }

  return exchangeFirebaseUserForSession({
    email: decodedToken.email,
    displayName: decodedToken.name || decodedToken.email || 'Firebase User',
    avatarUrl: decodedToken.picture || null,
  });
};

const authMiddleware = async (req, _res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    req.session = null;
    next();
    return;
  }

  const token = authHeader.slice('Bearer '.length);

  try {
    req.session = await resolveFirebaseSession(token);
    next();
  } catch (_error) {
    req.session = null;
    next();
  }
};

const nextCode = async (client, tableName, codeColumn) => {
  const { rows } = await client.query(
    `SELECT COALESCE(MAX("${codeColumn}"), 0) AS next_code FROM "public"."${tableName}"`,
  );
  return Number(rows[0]?.next_code || 0) + 1;
};

const resolveAuthorCode = async (client, authorName, required = false) => {
  const name = trimToNull(authorName);

  if (!name) {
    return required ? 0 : null;
  }

  const existing = await client.query(
    'SELECT "AuthorCode" FROM "public"."tblAuthor" WHERE LOWER("Author") = LOWER($1) LIMIT 1',
    [name],
  );

  if (existing.rows.length > 0) {
    return Number(existing.rows[0].AuthorCode ?? existing.rows[0].authorcode);
  }

  const code = await nextCode(client, 'tblAuthor', 'AuthorCode');
  await client.query(
    'INSERT INTO "public"."tblAuthor" ("AuthorCode", "Author") VALUES ($1, $2)',
    [code, name],
  );
  return code;
};

const resolveSubjectCode = async (client, subjectName) => {
  const name = trimToNull(subjectName);

  if (!name) {
    return null;
  }

  const existing = await client.query(
    'SELECT "SubjectCode" FROM "public"."tblSubject" WHERE LOWER("subject") = LOWER($1) LIMIT 1',
    [name],
  );

  if (existing.rows.length > 0) {
    return Number(existing.rows[0].SubjectCode ?? existing.rows[0].subjectcode);
  }

  const code = await nextCode(client, 'tblSubject', 'SubjectCode');
  await client.query(
    'INSERT INTO "public"."tblSubject" ("SubjectCode", "subject") VALUES ($1, $2)',
    [code, name],
  );
  return code;
};

const mapCatalogRecord = (row, index = 0) => ({
  id: index + 1,
  controlno: row.controlno || '',
  title: row.title || '',
  author: row.author || 'Unknown',
  callno: row.callno || '',
  year: row.year || '',
});

const mapPatron = (row) => ({
  name: row.name || '',
  idno: row.idno || '',
  group_name: row.group_name || '',
  expiry: row.expiry ? new Date(row.expiry).toISOString() : null,
  dept: row.dept || null,
  phone: row.phone || null,
  email: row.email || null,
  unpaid_fine: Number(row.unpaid_fine || 0),
});

const mapHolding = (row) => ({
  controlno: row.controlno || '',
  accession: row.accession || '',
  copy: row.copy || '',
  location: row.location || '',
  due_date: (row.DueDate || row.duedate) ? new Date(row.DueDate || row.duedate).toISOString() : undefined,
  status: row.status || 'Available',
  last_audit: row.last_audit ? new Date(row.last_audit).toISOString() : undefined,
});

const loadPermissionSnapshot = async (lookupValues) => {
  const lookups = [...new Set(lookupValues.map((value) => String(value || '').trim()).filter(Boolean))];

  if (lookups.length === 0) {
    throw forbidden('No RBAC lookup values were provided for this account.');
  }

  const { rows } = await pool.query(
    `
      SELECT
        r."RoleName" AS role_name,
        p."PermName" AS perm_name,
        ur."Idno" AS linked_idno
      FROM "public"."tblUserRoles" ur
      INNER JOIN "public"."tblRoles" r
        ON r."RoleID" = ur."RoleID"
      LEFT JOIN "public"."tblRolePermissions" rp
        ON rp."RoleID" = r."RoleID"
      LEFT JOIN "public"."tblPermissions" p
        ON p."PermID" = rp."PermID"
      WHERE ur."username" = ANY($1::text[]) OR ur."Idno" = ANY($1::text[])
    `,
    [lookups],
  );

  const roles = [...new Set(rows.map((row) => row.role_name).filter(Boolean))];
  const permissions = [...new Set(rows.map((row) => row.perm_name).filter(Boolean))];
  const linkedRow = rows.find((row) => row.linked_idno);

  if (roles.length === 0) {
    throw forbidden('No RBAC role is assigned to this account.');
  }

  return {
    roles,
    permissions,
    linkedIdno: linkedRow?.linked_idno || null,
  };
};

const loadUserProfileByIdentifiers = async (lookupValues, fallbackDisplayName) => {
  const lookups = [...new Set(lookupValues.map((value) => String(value || '').trim()).filter(Boolean))];

  if (lookups.length === 0) {
    return null;
  }

  const { rows } = await pool.query(
    `
      SELECT "Name" AS display_name, "Idno" AS idno, "Email" AS email
      FROM "public"."tblUser"
      WHERE "Idno" = ANY($1::text[]) OR LOWER(COALESCE("Email", '')) = ANY($2::text[])
      LIMIT 1
    `,
    [lookups, lookups.map((value) => value.toLowerCase())],
  );

  if (rows.length === 0) {
    return null;
  }

  const record = rows[0];
  return {
    displayName: record.display_name || fallbackDisplayName,
    idno: record.idno || null,
    email: record.email || null,
  };
};

const exchangeFirebaseUserForSession = async ({ email, displayName, avatarUrl }) => {
  const normalizedEmail = String(email || '').trim().toLowerCase();

  if (!normalizedEmail) {
    throw unauthorized('Firebase account is missing an email address.');
  }

  const profile = await loadUserProfileByIdentifiers([normalizedEmail], displayName || normalizedEmail);
  if (!profile?.idno) {
    throw forbidden(
      `No library user record is linked to Firebase email ${normalizedEmail}. Add the same email to tblUser.Email first.`,
    );
  }

  const permissionSnapshot = await loadPermissionSnapshot([profile.idno, normalizedEmail]);

  return buildSession({
    username: normalizedEmail,
    displayName: profile.displayName || displayName || normalizedEmail,
    idno: profile.idno,
    email: profile.email || normalizedEmail,
    avatarUrl: avatarUrl || null,
    roles: permissionSnapshot.roles,
    permissions: permissionSnapshot.permissions,
  });
};

app.use(authMiddleware);

app.get(
  '/api/health',
  asyncHandler(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  }),
);

app.get(
  '/api/auth/session',
  asyncHandler(async (req, res) => {
    if (!req.session) {
      throw unauthorized();
    }

    res.json({ session: req.session });
  }),
);

app.post(
  '/api/auth/logout',
  asyncHandler(async (_req, res) => {
    res.json({ ok: true });
  }),
);

app.get(
  '/api/catalog',
  requirePermission('catalog:read'),
  asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page || 1));
    const offset = (page - 1) * 20;

    const { rows } = await pool.query(
      `
        SELECT
          c."controlno" AS controlno,
          c."Title" AS title,
          a."Author" AS author,
          c."Callno" AS callno,
          c."Copyright" AS year
        FROM "public"."tblCat" c
        LEFT JOIN "public"."tblAuthor" a ON c."AuthorCode" = a."AuthorCode"
        ORDER BY
          CASE
            WHEN COALESCE(c."xNotes", '') LIKE 'Open Library presentation set:%' THEN 0
            ELSE 1
          END,
          c."Title" ASC
        LIMIT 20 OFFSET $1
      `,
      [offset],
    );

    res.json(rows.map((row, index) => mapCatalogRecord(row, index)));
  }),
);

app.get(
  '/api/catalog/count',
  requirePermission('catalog:read'),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM "public"."tblCat"');
    res.json({ count: Number(rows[0]?.count || 0) });
  }),
);

app.get(
  '/api/catalog/search',
  requirePermission('catalog:read'),
  asyncHandler(async (req, res) => {
    const query = String(req.query.query || '').trim();

    if (!query) {
      res.json([]);
      return;
    }

    const like = `%${query}%`;
    const { rows } = await pool.query(
      `
        SELECT
          c."controlno" AS controlno,
          c."Title" AS title,
          a."Author" AS author,
          c."Callno" AS callno,
          c."Copyright" AS year
        FROM "public"."tblCat" c
        LEFT JOIN "public"."tblAuthor" a ON c."AuthorCode" = a."AuthorCode"
        WHERE c."Title" ILIKE $1
           OR c."Callno" ILIKE $1
           OR COALESCE(c."ISBN", '') ILIKE $1
           OR COALESCE(a."Author", '') ILIKE $1
        ORDER BY c."Title" ASC
        LIMIT 50
      `,
      [like],
    );

    res.json(rows.map((row, index) => mapCatalogRecord(row, index)));
  }),
);

app.post(
  '/api/catalog',
  requirePermission('catalog:write'),
  asyncHandler(async (req, res) => {
    const entry = req.body?.entry || {};
    const controlno = String(entry.controlno || '').trim();
    const title = String(entry.title || '').trim();

    if (!controlno || !title) {
      throw new Error('Control number and title are required.');
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const authorCode = await resolveAuthorCode(client, entry.author, true);
      const subject1Code = await resolveSubjectCode(client, entry.subject1);
      const subject2Code = await resolveSubjectCode(client, entry.subject2);
      const subject3Code = await resolveSubjectCode(client, entry.subject3);
      const aeAuthor1Code = await resolveAuthorCode(client, entry.addedauthor1);
      const aeAuthor2Code = await resolveAuthorCode(client, entry.addedauthor2);
      const aeAuthor3Code = await resolveAuthorCode(client, entry.addedauthor3);

      await client.query(
        `
          INSERT INTO "public"."tblCat" (
            "controlno",
            "Title",
            "Callno",
            "AuthorCode",
            "Edition",
            "Pagination",
            "Publisher",
            "Pubplace",
            "Copyright",
            "ISBN",
            "Subject1Code",
            "Subject2Code",
            "Subject3Code",
            "SeriesTitle",
            "AEntryTitle",
            "AEAuthor1Code",
            "AEAuthor2Code",
            "AEAuthor3Code",
            "Material",
            "xNotes"
          )
          VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
            $11, $12, $13, $14, $15, $16, $17, $18, $19, $20
          )
        `,
        [
          controlno,
          title,
          trimToNull(entry.callno),
          authorCode,
          trimToNull(entry.edition),
          trimToNull(entry.pagination),
          trimToNull(entry.publisher),
          trimToNull(entry.pubplace),
          trimToNull(entry.copyright),
          trimToNull(entry.isbn),
          subject1Code,
          subject2Code,
          subject3Code,
          trimToNull(entry.series),
          trimToNull(entry.addedtitle),
          aeAuthor1Code,
          aeAuthor2Code,
          aeAuthor3Code,
          trimToNull(entry.material) || 'Book',
          trimToNull(entry.notes),
        ],
      );

      await client.query('COMMIT');
      res.status(201).json({ ok: true });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }),
);

app.get(
  '/api/catalog/:controlno',
  requirePermission('catalog:read'),
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      'SELECT * FROM "public"."tblCat" WHERE "controlno" = $1 LIMIT 1',
      [req.params.controlno],
    );

    if (rows.length === 0) {
      res.status(404).json({ error: 'Catalog entry not found.' });
      return;
    }

    const row = rows[0];
    res.json({
      controlno: row.controlno || '',
      title: row.Title || row.title || '',
      callno: row.Callno || row.callno || undefined,
      author_code: Number(row.AuthorCode || row.authorcode || 0),
      edition: row.Edition || row.edition || undefined,
      pagination: row.Pagination || row.pagination || undefined,
      publisher: row.Publisher || row.publisher || undefined,
      pubplace: row.Pubplace || row.pubplace || undefined,
      copyright: row.Copyright || row.copyright || undefined,
      isbn: row.ISBN || row.isbn || undefined,
      subject1_code: row.Subject1Code ?? row.subject1code ?? undefined,
      subject2_code: row.Subject2Code ?? row.subject2code ?? undefined,
      subject3_code: row.Subject3Code ?? row.subject3code ?? undefined,
      series_title: row.SeriesTitle || row.seriestitle || undefined,
      a_entry_title: row.AEntryTitle || row.aentrytitle || undefined,
      ae_author1_code: row.AEAuthor1Code ?? row.aeauthor1code ?? undefined,
      ae_author2_code: row.AEAuthor2Code ?? row.aeauthor2code ?? undefined,
      ae_author3_code: row.AEAuthor3Code ?? row.aeauthor3code ?? undefined,
      material: row.Material || row.material || undefined,
      x_notes: row.xNotes || row.xnotes || undefined,
    });
  }),
);

app.put(
  '/api/catalog/:controlno',
  requirePermission('catalog:write'),
  asyncHandler(async (req, res) => {
    const entry = req.body?.entry || {};
    await pool.query(
      `
        UPDATE "public"."tblCat"
        SET "Title" = $1,
            "Callno" = $2,
            "AuthorCode" = $3,
            "Edition" = $4,
            "Pagination" = $5,
            "Publisher" = $6,
            "Pubplace" = $7,
            "Copyright" = $8,
            "ISBN" = $9,
            "Subject1Code" = $10,
            "Subject2Code" = $11,
            "Subject3Code" = $12,
            "SeriesTitle" = $13,
            "AEntryTitle" = $14,
            "AEAuthor1Code" = $15,
            "AEAuthor2Code" = $16,
            "AEAuthor3Code" = $17,
            "Material" = $18,
            "xNotes" = $19
        WHERE "controlno" = $20
      `,
      [
        entry.title,
        trimToNull(entry.callno),
        Number(entry.author_code || 0),
        trimToNull(entry.edition),
        trimToNull(entry.pagination),
        trimToNull(entry.publisher),
        trimToNull(entry.pubplace),
        trimToNull(entry.copyright),
        trimToNull(entry.isbn),
        entry.subject1_code ?? null,
        entry.subject2_code ?? null,
        entry.subject3_code ?? null,
        trimToNull(entry.series_title),
        trimToNull(entry.a_entry_title),
        entry.ae_author1_code ?? null,
        entry.ae_author2_code ?? null,
        entry.ae_author3_code ?? null,
        trimToNull(entry.material),
        trimToNull(entry.x_notes),
        req.params.controlno,
      ],
    );

    res.json({ ok: true });
  }),
);

app.delete(
  '/api/catalog/:controlno',
  requirePermission('catalog:delete'),
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM "public"."tblCat" WHERE "controlno" = $1', [req.params.controlno]);
    res.json({ ok: true });
  }),
);

app.get(
  '/api/catalog/:controlno/holdings',
  requirePermission('catalog:read'),
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query(
      'SELECT * FROM "public"."tblHoldings" WHERE "controlno" = $1 ORDER BY "Accession" ASC',
      [req.params.controlno],
    );
    res.json(rows.map(mapHolding));
  }),
);

app.post(
  '/api/holdings',
  requirePermission('catalog:write'),
  asyncHandler(async (req, res) => {
    const holding = req.body?.holding || {};
    await pool.query(
      `
        INSERT INTO "public"."tblHoldings" ("controlno", "Accession", "Copy", "Location", "Status")
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT ("Accession") DO UPDATE
        SET "Location" = EXCLUDED."Location",
            "Copy" = EXCLUDED."Copy",
            "Status" = EXCLUDED."Status"
      `,
      [
        holding.controlno,
        holding.accession,
        holding.copy,
        holding.location,
        holding.status || 'Available',
      ],
    );
    res.json({ ok: true });
  }),
);

app.delete(
  '/api/holdings/:accession',
  requirePermission('catalog:delete'),
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM "public"."tblHoldings" WHERE "Accession" = $1', [req.params.accession]);
    res.json({ ok: true });
  }),
);

app.get(
  '/api/patrons',
  requirePermission('patrons:read'),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `
        SELECT
          "Name" AS name,
          "Idno" AS idno,
          "GroupName" AS group_name,
          "Expiry" AS expiry,
          "Dept" AS dept,
          "Phone" AS phone,
          "Email" AS email,
          COALESCE("UnpaidFine", 0) AS unpaid_fine
        FROM "public"."tblUser"
        ORDER BY "Name" ASC
      `,
    );

    res.json(rows.map(mapPatron));
  }),
);

app.post(
  '/api/patrons',
  requirePermission('patrons:write'),
  asyncHandler(async (req, res) => {
    const patron = req.body?.patron || {};
    await pool.query(
      `
        INSERT INTO "public"."tblUser" ("Name", "Idno", "GroupName", "Expiry", "Dept", "Phone", "Email", "UnpaidFine")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `,
      [
        patron.name,
        patron.idno,
        patron.group_name,
        patron.expiry ? new Date(patron.expiry) : null,
        trimToNull(patron.dept),
        trimToNull(patron.phone),
        trimToNull(patron.email),
        Number(patron.unpaid_fine || 0),
      ],
    );
    res.status(201).json({ ok: true });
  }),
);

app.put(
  '/api/patrons/:idno',
  requirePermission('patrons:write'),
  asyncHandler(async (req, res) => {
    const patron = req.body?.patron || {};
    await pool.query(
      `
        UPDATE "public"."tblUser"
        SET "Name" = $1,
            "GroupName" = $2,
            "Expiry" = $3,
            "Dept" = $4,
            "Phone" = $5,
            "Email" = $6,
            "UnpaidFine" = $7
        WHERE "Idno" = $8
      `,
      [
        patron.name,
        patron.group_name,
        patron.expiry ? new Date(patron.expiry) : null,
        trimToNull(patron.dept),
        trimToNull(patron.phone),
        trimToNull(patron.email),
        Number(patron.unpaid_fine || 0),
        req.params.idno,
      ],
    );
    res.json({ ok: true });
  }),
);

app.delete(
  '/api/patrons/:idno',
  requirePermission('patrons:delete'),
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM "public"."tblUser" WHERE "Idno" = $1', [req.params.idno]);
    res.json({ ok: true });
  }),
);

app.post(
  '/api/patrons/:idno/pay-fine',
  requirePermission('circulation:write'),
  asyncHandler(async (req, res) => {
    const amount = Number(req.body?.amount || 0);
    await pool.query(
      'UPDATE "public"."tblUser" SET "UnpaidFine" = GREATEST(0, COALESCE("UnpaidFine", 0) - $1) WHERE "Idno" = $2',
      [amount, req.params.idno],
    );
    await pool.query(
      'INSERT INTO "public"."tblFineCode" ("AmountPay", "Idno", "dtePay", "Cashier") VALUES ($1, $2, NOW(), $3)',
      [amount, req.params.idno, 'Web'],
    );
    res.json({ ok: true });
  }),
);

app.get(
  '/api/circulation/active-loans',
  requirePermission('circulation:read'),
  asyncHandler(async (req, res) => {
    const idno = String(req.query.idno || '').trim();
    const params = [];
    let whereClause = 'WHERE r."dteReturn" IS NULL';

    if (idno) {
      params.push(idno);
      whereClause += ` AND r."Idno" = $${params.length}`;
    }

    const { rows } = await pool.query(
      `
        SELECT
          r."Accession" AS accession,
          r."dteBorrow" AS dte_borrow,
          r."dteDue" AS dte_due,
          r."dteReturn" AS dte_return,
          r."FineCode" AS fine_code,
          r."Idno" AS idno
        FROM "public"."tblRent" r
        ${whereClause}
        ORDER BY r."dteBorrow" DESC
      `,
      params,
    );

    res.json(rows);
  }),
);

app.get(
  '/api/circulation/stats',
  requirePermission('circulation:read'),
  asyncHandler(async (_req, res) => {
    const [activeResult, overdueResult, fineResult] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM "public"."tblRent" WHERE "dteReturn" IS NULL'),
      pool.query(
        'SELECT COUNT(*)::int AS count FROM "public"."tblRent" WHERE "dteReturn" IS NULL AND "dteDue" < NOW()',
      ),
      pool.query('SELECT COALESCE(SUM("UnpaidFine"), 0)::int AS total FROM "public"."tblUser"'),
    ]);

    res.json({
      total_active: Number(activeResult.rows[0]?.count || 0),
      total_overdue: Number(overdueResult.rows[0]?.count || 0),
      total_fines: Number(fineResult.rows[0]?.total || 0),
    });
  }),
);

app.get(
  '/api/circulation/overdue-items',
  requirePermission('circulation:read'),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `
        SELECT
          r."Accession" AS accession,
          c."Title" AS title,
          u."Name" AS patron_name,
          r."Idno" AS idno,
          r."dteDue" AS due_date,
          GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - r."dteDue")) / 86400))::int AS days_overdue
        FROM "public"."tblRent" r
        INNER JOIN "public"."tblHoldings" h ON h."Accession" = r."Accession"
        INNER JOIN "public"."tblCat" c ON c."controlno" = h."controlno"
        LEFT JOIN "public"."tblUser" u ON u."Idno" = r."Idno"
        WHERE r."dteReturn" IS NULL AND r."dteDue" < NOW()
        ORDER BY r."dteDue" ASC
      `,
    );

    res.json(rows);
  }),
);

app.post(
  '/api/circulation/check-out',
  requirePermission('circulation:write'),
  asyncHandler(async (req, res) => {
    const accession = String(req.body?.accession || '').trim();
    const idno = String(req.body?.idno || '').trim();
    const now = new Date();
    const due = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    await pool.query(
      'INSERT INTO "public"."tblRent" ("Accession", "dteBorrow", "dteDue", "Idno") VALUES ($1, $2, $3, $4)',
      [accession, now, due, idno],
    );
    await pool.query('UPDATE "public"."tblHoldings" SET "Status" = $1 WHERE "Accession" = $2', [
      'Checked Out',
      accession,
    ]);

    res.json({ ok: true });
  }),
);

app.post(
  '/api/circulation/return-item',
  requirePermission('circulation:write'),
  asyncHandler(async (req, res) => {
    const accession = String(req.body?.accession || '').trim();
    await pool.query(
      'UPDATE "public"."tblRent" SET "dteReturn" = NOW() WHERE "Accession" = $1 AND "dteReturn" IS NULL',
      [accession],
    );
    await pool.query('UPDATE "public"."tblHoldings" SET "Status" = $1 WHERE "Accession" = $2', [
      'Available',
      accession,
    ]);

    res.json({ fine: 0 });
  }),
);

app.post(
  '/api/inventory/audit',
  requirePermission('inventory:audit'),
  asyncHandler(async (req, res) => {
    const accession = String(req.body?.accession || '').trim();
    await pool.query(
      `
        UPDATE "public"."tblHoldings"
        SET "last_audit" = NOW(),
            "Status" = CASE WHEN "Status" = 'Missing' THEN 'Available' ELSE "Status" END
        WHERE "Accession" = $1
      `,
      [accession],
    );

    const { rows } = await pool.query(
      `
        SELECT
          h."Accession" AS accession,
          c."Title" AS title,
          h."Location" AS location,
          h."Status" AS status,
          h."last_audit" AS last_audit
        FROM "public"."tblHoldings" h
        LEFT JOIN "public"."tblCat" c ON c."controlno" = h."controlno"
        WHERE h."Accession" = $1
        LIMIT 1
      `,
      [accession],
    );

    if (rows.length === 0) {
      throw new Error(`Accession ${accession} was not found.`);
    }

    const row = rows[0];
    res.json({
      accession: row.accession,
      title: row.title || 'Scanned Item',
      location: row.location || 'Library',
      status: row.status || 'Available',
      last_audit: row.last_audit ? new Date(row.last_audit).toISOString() : null,
    });
  }),
);

app.get(
  '/api/reports/financial',
  requirePermission('reports:read'),
  asyncHandler(async (_req, res) => {
    const [summaryResult, recentResult] = await Promise.all([
      pool.query(
        `
          SELECT
            COALESCE(SUM("AmountPay"), 0)::int AS total_collected,
            (
              SELECT COALESCE(SUM("UnpaidFine"), 0)::int
              FROM "public"."tblUser"
            ) AS total_outstanding
          FROM "public"."tblFineCode"
        `,
      ),
      pool.query(
        `
          SELECT
            f."AmountPay" AS amount_pay,
            f."Idno" AS idno,
            f."dtePay" AS dte_pay,
            f."Cashier" AS cashier,
            u."Name" AS patron_name
          FROM "public"."tblFineCode" f
          LEFT JOIN "public"."tblUser" u ON u."Idno" = f."Idno"
          ORDER BY f."dtePay" DESC
          LIMIT 50
        `,
      ),
    ]);

    res.json({
      total_collected: Number(summaryResult.rows[0]?.total_collected || 0),
      total_outstanding: Number(summaryResult.rows[0]?.total_outstanding || 0),
      recent_payments: recentResult.rows,
    });
  }),
);

app.get(
  '/api/reports/acquisitions',
  requirePermission('reports:read'),
  asyncHandler(async (req, res) => {
    const startDate = trimToNull(String(req.query.startDate || ''));
    const endDate = trimToNull(String(req.query.endDate || ''));
    const clauses = [];
    const params = [];

    if (startDate) {
      params.push(new Date(startDate));
      clauses.push(`h."date_acquired" >= $${params.length}`);
    }

    if (endDate) {
      params.push(new Date(endDate));
      clauses.push(`h."date_acquired" <= $${params.length}`);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const { rows } = await pool.query(
      `
        SELECT
          h."Accession" AS accession,
          c."Title" AS title,
          a."Author" AS author,
          h."date_acquired" AS date_acquired
        FROM "public"."tblHoldings" h
        LEFT JOIN "public"."tblCat" c ON c."controlno" = h."controlno"
        LEFT JOIN "public"."tblAuthor" a ON a."AuthorCode" = c."AuthorCode"
        ${whereClause}
        ORDER BY h."date_acquired" DESC NULLS LAST, h."Accession" ASC
      `,
      params,
    );

    res.json(rows);
  }),
);

app.get(
  '/api/authorities/authors',
  requirePermission('catalog:read'),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      'SELECT "Author" AS author, "AuthorCode" AS author_code FROM "public"."tblAuthor" ORDER BY "Author" ASC',
    );
    res.json(rows);
  }),
);

app.put(
  '/api/authorities/authors/:code',
  requirePermission('authorities:write'),
  asyncHandler(async (req, res) => {
    await pool.query('UPDATE "public"."tblAuthor" SET "Author" = $1 WHERE "AuthorCode" = $2', [
      trimToNull(req.body?.name),
      Number(req.params.code),
    ]);
    res.json({ ok: true });
  }),
);

app.delete(
  '/api/authorities/authors/:code',
  requirePermission('authorities:write'),
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM "public"."tblAuthor" WHERE "AuthorCode" = $1', [Number(req.params.code)]);
    res.json({ ok: true });
  }),
);

app.get(
  '/api/authorities/subjects',
  requirePermission('catalog:read'),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      'SELECT "subject" AS subject, "SubjectCode" AS subject_code FROM "public"."tblSubject" ORDER BY "subject" ASC',
    );
    res.json(rows);
  }),
);

app.put(
  '/api/authorities/subjects/:code',
  requirePermission('authorities:write'),
  asyncHandler(async (req, res) => {
    await pool.query('UPDATE "public"."tblSubject" SET "subject" = $1 WHERE "SubjectCode" = $2', [
      trimToNull(req.body?.name),
      Number(req.params.code),
    ]);
    res.json({ ok: true });
  }),
);

app.delete(
  '/api/authorities/subjects/:code',
  requirePermission('authorities:write'),
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM "public"."tblSubject" WHERE "SubjectCode" = $1', [Number(req.params.code)]);
    res.json({ ok: true });
  }),
);

app.get(
  '/api/reservations',
  requirePermission('circulation:read'),
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query(
      `
        SELECT
          r."RecNumber" AS rec_number,
          r."Idno" AS idno,
          r."Accession" AS accession,
          r."DateReserve" AS date_reserve,
          r."ReserveUntil" AS reserve_until,
          r."IsServed" AS is_served,
          u."Name" AS patron_name,
          h."controlno" AS item_title
        FROM "public"."tblReserve" r
        LEFT JOIN "public"."tblUser" u ON u."Idno" = r."Idno"
        LEFT JOIN "public"."tblHoldings" h ON h."Accession" = r."Accession"
        WHERE r."IsServed" = 'N'
        ORDER BY r."DateReserve" ASC
      `,
    );

    res.json(rows);
  }),
);

app.post(
  '/api/reservations',
  requirePermission('reservations:write'),
  asyncHandler(async (req, res) => {
    const idno = String(req.body?.idno || '').trim();
    const accession = String(req.body?.accession || '').trim();
    const { rows } = await pool.query('SELECT COALESCE(MAX("RecNumber"), 0)::int AS max_rec FROM "public"."tblReserve"');
    const nextRec = Number(rows[0]?.max_rec || 0) + 1;
    const now = new Date();
    const until = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    await pool.query(
      `
        INSERT INTO "public"."tblReserve" ("RecNumber", "Idno", "Accession", "DateReserve", "ReserveUntil", "IsServed")
        VALUES ($1, $2, $3, $4, $5, 'N')
      `,
      [nextRec, idno, accession, now, until],
    );

    res.status(201).json({ ok: true });
  }),
);

app.post(
  '/api/reservations/:recNumber/serve',
  requirePermission('reservations:write'),
  asyncHandler(async (req, res) => {
    await pool.query('UPDATE "public"."tblReserve" SET "IsServed" = $1 WHERE "RecNumber" = $2', [
      'Y',
      Number(req.params.recNumber),
    ]);
    res.json({ ok: true });
  }),
);

app.delete(
  '/api/reservations/:recNumber',
  requirePermission('reservations:write'),
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM "public"."tblReserve" WHERE "RecNumber" = $1', [Number(req.params.recNumber)]);
    res.json({ ok: true });
  }),
);

app.use((error, _req, res, _next) => {
  const status = error?.status || 500;
  const message = error?.message || 'Internal server error.';
  res.status(status).json({ error: message });
});

export { app, pool };
export default app;

if (isDirectExecution) {
  app.listen(port, () => {
    console.log(`infoLib web API listening on http://localhost:${port}`);
    if (appConfigPath) {
      console.log(`infoLib web API database source: ${appConfigPath}`);
    }
  });
}
