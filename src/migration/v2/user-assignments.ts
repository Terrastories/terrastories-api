/**
 * The owner-made list that places V1 users without a community (SPEC-V2 §6.2).
 *
 * The list is private and holds numeric ids only. Errors name line numbers,
 * ids and codes, never the text of the file.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export interface UserAssignment {
  /** Source ids, in canonical decimal form (as captured from Rails). */
  userId: string;
  communityId: string;
}

export interface UserAssignmentList {
  sha256: string;
  assignments: UserAssignment[];
}

export class UserAssignmentError extends Error {
  constructor(problems: readonly string[]) {
    super(
      'User assignment list rejected (' +
        problems.length +
        ' problem(s)); nothing was written:\n' +
        problems.map((problem) => '  ' + problem).join('\n')
    );
    this.name = 'UserAssignmentError';
  }
}

const HEADER = 'user_id,community_id';
const ENTRY = /^([1-9][0-9]{0,9}),([1-9][0-9]{0,9})$/;
/**
 * V2 ids are PostgreSQL `integer` (at most 2147483647). The load restarts each
 * id sequence at the highest id + 1, which must fit too.
 */
const MAX_ID = 2_147_483_646;

/**
 * Parse the list: the exact header line, then one `<user id>,<community id>`
 * line per user. No spaces, quotes, comments or blank lines.
 */
export function parseUserAssignments(text: string): UserAssignment[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const problems: string[] = [];
  const assignments: UserAssignment[] = [];
  if (lines[0] !== HEADER) problems.push('line 1 assignment_header_invalid');
  for (const [index, line] of lines.entries()) {
    if (index === 0) continue;
    const match = ENTRY.exec(line);
    if (!match || Number(match[1]) > MAX_ID || Number(match[2]) > MAX_ID) {
      problems.push('line ' + (index + 1) + ' assignment_line_invalid');
      continue;
    }
    assignments.push({ userId: match[1]!, communityId: match[2]! });
  }
  if (problems.length === 0 && assignments.length === 0) {
    problems.push('assignment_list_empty');
  }
  if (problems.length > 0) throw new UserAssignmentError(problems);
  return assignments;
}

export async function readUserAssignments(
  path: string
): Promise<UserAssignmentList> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    // The path is not repeated: a file name can hold a person's name.
    throw new UserAssignmentError(['assignment_file_unreadable']);
  }
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    assignments: parseUserAssignments(bytes.toString('utf8')),
  };
}
