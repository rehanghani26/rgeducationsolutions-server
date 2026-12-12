export const unavailableStudentStatuses = ['hold', 'transferred'];
export const isStudentUnavailable = (student) => unavailableStudentStatuses.includes(student?.status);
export const isStudentVisible = (student) => !isStudentUnavailable(student);
export const studentVisibilityFilter = { status: { $nin: unavailableStudentStatuses } };

export function studentAccessError(student) {
  if (student?.status === 'hold') return 'Your student account is on hold. Contact your school.';
  if (student?.status === 'transferred') return 'Your student enrollment has ended. Contact your school.';
  return null;
}
