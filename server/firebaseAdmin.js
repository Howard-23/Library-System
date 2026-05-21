const parseServiceAccountJson = () => {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    return {
      projectId: parsed.project_id,
      clientEmail: parsed.client_email,
      privateKey:
        typeof parsed.private_key === 'string' ? parsed.private_key.replace(/\\n/g, '\n') : null,
    };
  } catch (_error) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
  }
};

const resolveServiceAccount = () => {
  const fromJson = parseServiceAccountJson();
  if (fromJson) {
    return fromJson;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (projectId && clientEmail && privateKey) {
    return { projectId, clientEmail, privateKey };
  }

  return null;
};

let firebaseAuth = null;
let firebaseAdminModulesPromise = null;

const loadFirebaseAdminModules = async () => {
  if (!firebaseAdminModulesPromise) {
    firebaseAdminModulesPromise = Promise.all([
      import('firebase-admin/app'),
      import('firebase-admin/auth'),
    ]).catch((error) => {
      firebaseAdminModulesPromise = null;

      if (error?.code === 'ERR_MODULE_NOT_FOUND') {
        throw new Error(
          'firebase-admin is not installed for the server. Run `npm --prefix server install` to restore dependencies.',
        );
      }

      throw error;
    });
  }

  return firebaseAdminModulesPromise;
};

export const getFirebaseAdminAuth = async () => {
  if (firebaseAuth) {
    return firebaseAuth;
  }

  const credentials = resolveServiceAccount();
  if (!credentials) {
    throw new Error(
      'Firebase Admin is not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY on the server.',
    );
  }

  const [{ cert, getApp, getApps, initializeApp }, { getAuth }] = await loadFirebaseAdminModules();
  const app =
    getApps().length > 0
      ? getApp()
      : initializeApp({
          credential: cert({
            projectId: credentials.projectId,
            clientEmail: credentials.clientEmail,
            privateKey: credentials.privateKey,
          }),
        });

  firebaseAuth = getAuth(app);
  return firebaseAuth;
};
