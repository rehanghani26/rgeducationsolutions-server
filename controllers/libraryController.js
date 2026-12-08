import {
  deleteBook,
  getLibraryBooks,
  getLibraryHistory,
  getLibraryIssues,
  getLibraryWorkspace,
  getStudentLibrarySummary,
  issueBook,
  readLibrarySettings,
  renewBook,
  returnBook,
  saveBook,
  saveLibrarySettings,
  searchBorrowers,
  setBookStatus,
  settleLibraryFine,
} from '../services/libraryService.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

const handle = (run, status = 200) => async (req, res) => {
  try {
    const payload = await run(req);
    const extra = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    return sendSuccess(res, undefined, payload, status, extra);
  } catch (error) {
    if (error.code === 11000) {
      return sendError(res, 'A book with this ISBN already exists in the school library.', 409);
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return sendError(res, 'Check the library details and try again.', 400);
    }
    if (error.statusCode) {
      return sendError(res, error.message, error.statusCode);
    }
    console.error('Library operation failed:', error);
    return sendError(res, 'Unable to complete this library operation.', 500);
  }
};

export const workspace = handle(getLibraryWorkspace);
export const books = handle(getLibraryBooks);
export const createBook = handle(async (req) => ({ book: await saveBook(req) }), 201);
export const updateBook = handle(async (req) => ({ book: await saveBook(req, req.params.id) }));
export const updateBookStatus = handle(async (req) => ({
  book: await setBookStatus(req, req.params.id, req.body?.status),
}));
export const removeBook = handle((req) => deleteBook(req, req.params.id));
export const issues = handle(getLibraryIssues);
export const borrowers = handle(searchBorrowers);
export const studentLibrary = handle((req) =>
  getStudentLibrarySummary(req, req.params.studentId)
);
export const issue = handle(async (req) => ({ record: await issueBook(req) }), 201);
export const returnLoan = handle(async (req) => ({ record: await returnBook(req, req.params.id) }));
export const renewLoan = handle(async (req) => ({ record: await renewBook(req, req.params.id) }));
export const settleFine = handle(async (req) => ({ record: await settleLibraryFine(req, req.params.id) }));
export const history = handle(getLibraryHistory);
export const getSettings = handle(async (req) => ({ settings: await readLibrarySettings(req) }));
export const updateSettings = handle(saveLibrarySettings);
