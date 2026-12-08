/**
 * @file notice.tools.js
 * @description AI Tool definitions and executors for Notices/Announcements.
 */

import * as noticeService from '../../services/noticeService.js';

export const noticeToolDefinitions = [
  {
    name: 'getNotices',
    description:
      'List announcements and notices visible to the current user role. Use for "show announcements", "recent notices".',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Search by title or content.' },
        status: { type: 'string', description: '"active", "scheduled", "history", or "all". Default: "active".' },
        limit: { type: 'number', description: 'Max records (default 10).' },
      },
    },
  },
  {
    name: 'createNotice',
    description:
      'Create, publish, or schedule a new role-targeted notice or announcement. Title and content are required.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Notice title (required).' },
        content: { type: 'string', description: 'Notice content/message (required).' },
        category: {
          type: 'string',
          description: 'Category: "General", "Academic", "Exam", "Event", "Holiday", "Fee", "Transport", "Urgent". Default: "General".',
        },
        priority: {
          type: 'string',
          description: '"low", "medium", "high", "urgent". Default: "medium".',
        },
        targetRoles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Target roles e.g. ["all"], ["teacher", "student"], ["accountant"]. Default: ["all"].',
        },
        publishAt: {
          type: 'string',
          description: 'Optional ISO timestamp to schedule future publishing.',
        },
        expiresAt: {
          type: 'string',
          description: 'Optional ISO timestamp when the notice expires.',
        },
        pinned: {
          type: 'boolean',
          description: 'Pin notice to the top of the board.',
        },
        sendNotification: {
          type: 'boolean',
          description: 'Whether to dispatch notifications on publish. Default: true.',
        },
      },
      required: ['title', 'content'],
    },
  },
];

function buildMockReq(args, context, body = {}) {
  return {
    schoolId: context.schoolId || context.user?.schoolId,
    user: context.user,
    roleAccess: context.roleAccess || context.policy,
    ip: context.ip || 'AI',
    headers: { 'user-agent': 'AI-Assistant' },
    query: args || {},
    body,
  };
}

export const noticeToolExecutors = {
  async getNotices(args, context) {
    const limit = Math.min(args.limit || 10, 30);
    const req = buildMockReq(args, context);
    const result = await noticeService.listNotices(req, {
      search: args.search || '',
      status: args.status || 'active',
      limit,
      page: 1,
    });

    return {
      success: true,
      count: result.notices.length,
      total: result.pagination?.total || result.notices.length,
      summary: result.summary,
      notices: result.notices.map(formatNotice),
    };
  },

  async createNotice(args, context) {
    if (!args.title) return { success: false, error: 'Notice title is required.' };
    if (!args.content) return { success: false, error: 'Notice content is required.' };

    try {
      const req = buildMockReq(args, context, {
        title: args.title,
        content: args.content,
        category: args.category || 'General',
        priority: args.priority || 'medium',
        targetRoles: args.targetRoles?.length ? args.targetRoles : ['all'],
        scheduleMode: args.publishAt ? 'scheduled' : 'immediate',
        publishAt: args.publishAt || undefined,
        expiresAt: args.expiresAt || undefined,
        pinned: Boolean(args.pinned),
        sendNotification: args.sendNotification !== false,
      });

      const notice = await noticeService.createNotice(req);
      const statusText =
        notice.effectiveStatus === 'scheduled'
          ? `scheduled for ${new Date(notice.publishAt).toLocaleString()}`
          : 'published successfully';

      return {
        success: true,
        message: `Notice "${args.title}" ${statusText}.`,
        notice: formatNotice(notice),
      };
    } catch (err) {
      return { success: false, error: err.message || 'Unable to create notice.' };
    }
  },
};

function formatNotice(n) {
  return {
    id: n._id || n.id,
    noticeCode: n.noticeCode || '',
    title: n.title,
    content: n.content?.slice(0, 200) + (n.content?.length > 200 ? '...' : ''),
    category: n.category || 'General',
    priority: n.priority || 'medium',
    status: n.effectiveStatus || n.status || 'published',
    targetRoles: n.targetRoles || ['all'],
    author: n.author || 'Administration',
    publishAt: n.publishAt ? new Date(n.publishAt).toISOString() : '-',
    createdAt: n.createdAt ? new Date(n.createdAt).toISOString().split('T')[0] : '-',
  };
}
