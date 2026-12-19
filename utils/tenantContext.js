import { AsyncLocalStorage } from "node:async_hooks";

// File: tenantContext.js
// Thread-safe request-scoped tenant context using Node.js AsyncLocalStorage.
// Stores authenticated schoolId and user information across asynchronous call stacks.

const asyncLocalStorage = new AsyncLocalStorage();

export const tenantContext = {
  // Runs a function or middleware chain within a scoped tenant context.
  run(store, callback) {
    return asyncLocalStorage.run(store, callback);
  },

  // Retrieves the current context store.
  getStore() {
    return asyncLocalStorage.getStore();
  },

  // Retrieves the active schoolId for the current asynchronous execution stack.
  getSchoolId() {
    const store = asyncLocalStorage.getStore();
    return store?.schoolId || null;
  },

  // Retrieves the active authenticated user for the current asynchronous execution stack.
  getUser() {
    const store = asyncLocalStorage.getStore();
    return store?.user || null;
  },

  // Checks whether tenant filtering should be bypassed (e.g. for super platform admin).
  isSkipped() {
    const store = asyncLocalStorage.getStore();
    return Boolean(store?.skipTenantFilter);
  },

  // Runs an operation with tenant filter bypassed.
  runWithSkip(callback) {
    const current = asyncLocalStorage.getStore() || {};
    return asyncLocalStorage.run({ ...current, skipTenantFilter: true }, callback);
  },
};

// Returns the base model directly for the shared-collection architecture.
// Maintained for transparent backward compatibility across existing model definitions.
export const createDynamicModelProxy = (modelName, baseModel) => {
  return baseModel;
};

export default tenantContext;
