import { relations } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const profiles = pgTable(
  'profiles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    uid: text('uid').notNull().unique(),
    email: text('email').notNull(),
    displayName: text('display_name').default('').notNull(),
    photoUrl: text('photo_url').default('').notNull(),
    preferredLanguage: text('preferred_language').default('auto').notNull(),
    themePreference: text('theme_preference').default('light').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('idx_profiles_uid').on(table.uid)]
);

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    description: text('description').default('').notNull(),
    languageMode: text('language_mode').default('auto').notNull(),
    platformFormat: text('platform_format').default('youtube_video').notNull(),
    status: text('status').default('PENDING').notNull(), // 'PENDING' | 'ACCEPTED' | 'REJECTED'
    selectedDate: text('selected_date'), // 'YYYY-MM-DD'
    reminderScheduledAt: timestamp('reminder_scheduled_at', { withTimezone: true }),
    reminderStatus: text('reminder_status').default('none').notNull(), // 'none' | 'scheduled' | 'sent' | 'cancelled' | 'past_skipped' | 'failed'
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_projects_user_id').on(table.userId),
    index('idx_projects_updated_at').on(table.updatedAt),
    index('idx_projects_status').on(table.status),
  ]
);

export const recordings = pgTable(
  'recordings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    sourceType: text('source_type').notNull(), // 'microphone' | 'upload'
    mimeType: text('mime_type').notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull(),
    durationSeconds: real('duration_seconds').default(0).notNull(),
    storageKey: text('storage_key').notNull(),
    originalFilename: text('original_filename').default('').notNull(),
    uploadStatus: text('upload_status').default('uploaded').notNull(), // 'uploaded' | 'error'
    transcriptionStatus: text('transcription_status').default('pending').notNull(), // 'pending' | 'transcribing' | 'completed' | 'error'
    status: text('status').default('uploaded').notNull(), // 'uploaded' | 'transcribing' | 'transcribed' | 'error'
    errorMessage: text('error_message').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_recordings_user_id').on(table.userId),
    index('idx_recordings_project_id').on(table.projectId),
    index('idx_recordings_created_at').on(table.createdAt),
  ]
);

export interface TranscriptSegment {
  index: number;
  startTime?: string;
  endTime?: string;
  language?: string;
  text: string;
}

export const transcripts = pgTable(
  'transcripts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    recordingId: uuid('recording_id').references(() => recordings.id, {
      onDelete: 'set null',
    }),
    originalText: text('original_text').notNull(),
    finalText: text('final_text').notNull(),
    formattedText: text('formatted_text').default('').notNull(),
    scriptFormatType: text('script_format_type').default('narration').notNull(),
    detectedLanguage: text('detected_language').default('mixed').notNull(),
    wordCount: integer('word_count').default(0).notNull(),
    segmentsJson: jsonb('segments_json').$type<TranscriptSegment[]>().default([]).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_transcripts_user_id').on(table.userId),
    index('idx_transcripts_project_id').on(table.projectId),
  ]
);

export const corrections = pgTable(
  'corrections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    transcriptId: uuid('transcript_id')
      .references(() => transcripts.id, { onDelete: 'cascade' })
      .notNull(),
    orderIndex: integer('order_index').notNull(),
    category: text('category').notNull(),
    originalSnippet: text('original_snippet').notNull(),
    suggestedSnippet: text('suggested_snippet').notNull(),
    reason: text('reason').notNull(),
    isUncertain: boolean('is_uncertain').default(false).notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'accepted' | 'rejected'
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_corrections_user_id').on(table.userId),
    index('idx_corrections_project_id').on(table.projectId),
    index('idx_corrections_transcript_id').on(table.transcriptId),
  ]
);

export const scenes = pgTable(
  'scenes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    sceneNumber: integer('scene_number').notNull(),
    title: text('title').notNull(),
    location: text('location').default('').notNull(),
    timeOfDay: text('time_of_day').default('').notNull(),
    originalDialogue: text('original_dialogue').notNull(),
    voiceOver: text('voice_over').default('').notNull(),
    visualSuggestion: text('visual_suggestion').default('').notNull(),
    onScreenText: text('on_screen_text').default('').notNull(),
    sceneDescription: text('scene_description').default('').notNull(),
    platformNotes: text('platform_notes').default('').notNull(),
    durationEstimateSeconds: integer('duration_estimate_seconds').default(15).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_scenes_user_id').on(table.userId),
    index('idx_scenes_project_id').on(table.projectId),
  ]
);

export const exportsTable = pgTable(
  'exports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    format: text('format').notNull(), // 'docx' | 'pdf' | 'txt'
    exportScope: text('export_scope').notNull(), // 'original' | 'corrected' | 'scene_wise' | 'complete'
    filename: text('filename').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_exports_user_id').on(table.userId),
    index('idx_exports_project_id').on(table.projectId),
  ]
);

export const workTasks = pgTable(
  'work_tasks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    description: text('description').default('').notNull(),
    dueDate: text('due_date').notNull(), // 'YYYY-MM-DD' in Asia/Kolkata
    dueTime: text('due_time').notNull(), // 'HH:MM' in Asia/Kolkata
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    reminderOffsets: jsonb('reminder_offsets').$type<number[]>().default([]).notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'completed'
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_work_tasks_user_id').on(table.userId),
    index('idx_work_tasks_due_at').on(table.dueAt),
    index('idx_work_tasks_status').on(table.status),
  ]
);

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent').default('').notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    lastError: text('last_error').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_push_subscriptions_user_id').on(table.userId),
    index('idx_push_subscriptions_active').on(table.isActive),
  ]
);

export const scheduledNotifications = pgTable(
  'scheduled_notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    sourceType: text('source_type').notNull(),
    sourceId: uuid('source_id').notNull(),
    dedupeKey: text('dedupe_key').notNull().unique(),
    offsetMinutes: integer('offset_minutes').default(0).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    targetUrl: text('target_url').default('/').notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    status: text('status').default('pending').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    errorMessage: text('error_message').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_scheduled_notifications_user_id').on(table.userId),
    index('idx_scheduled_notifications_due').on(table.status, table.scheduledFor),
    index('idx_scheduled_notifications_source').on(table.sourceType, table.sourceId),
  ]
);

export const scriptReminders = pgTable(
  'script_reminders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    projectId: uuid('project_id')
      .references(() => projects.id, { onDelete: 'cascade' })
      .notNull(),
    selectedDate: text('selected_date').notNull(), // 'YYYY-MM-DD'
    dedupeKey: text('dedupe_key').notNull().unique(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    targetUrl: text('target_url').default('/?section=scripts').notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'processing' | 'sent' | 'cancelled' | 'failed' | 'past_skipped'
    attempts: integer('attempts').default(0).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    errorMessage: text('error_message').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_script_reminders_user_id').on(table.userId),
    index('idx_script_reminders_project_id').on(table.projectId),
    index('idx_script_reminders_due').on(table.status, table.scheduledFor),
  ]
);

export const workReminders = pgTable(
  'work_reminders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => profiles.id, { onDelete: 'cascade' })
      .notNull(),
    workTaskId: uuid('work_task_id')
      .references(() => workTasks.id, { onDelete: 'cascade' })
      .notNull(),
    dedupeKey: text('dedupe_key').notNull().unique(),
    offsetMinutes: integer('offset_minutes').default(0).notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    targetUrl: text('target_url').default('/?section=work').notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    status: text('status').default('pending').notNull(), // 'pending' | 'processing' | 'sent' | 'cancelled' | 'failed' | 'past_skipped'
    attempts: integer('attempts').default(0).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    errorMessage: text('error_message').default('').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_work_reminders_user_id').on(table.userId),
    index('idx_work_reminders_task_id').on(table.workTaskId),
    index('idx_work_reminders_due').on(table.status, table.scheduledFor),
  ]
);

export const appConfig = pgTable('app_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const profilesRelations = relations(profiles, ({ many }) => ({
  projects: many(projects),
  recordings: many(recordings),
  transcripts: many(transcripts),
  corrections: many(corrections),
  scenes: many(scenes),
  exports: many(exportsTable),
  workTasks: many(workTasks),
  pushSubscriptions: many(pushSubscriptions),
  scriptReminders: many(scriptReminders),
  workReminders: many(workReminders),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  owner: one(profiles, {
    fields: [projects.userId],
    references: [profiles.id],
  }),
  recordings: many(recordings),
  transcripts: many(transcripts),
  corrections: many(corrections),
  scenes: many(scenes),
  exports: many(exportsTable),
  reminders: many(scriptReminders),
}));

export const recordingsRelations = relations(recordings, ({ one }) => ({
  owner: one(profiles, {
    fields: [recordings.userId],
    references: [profiles.id],
  }),
  project: one(projects, {
    fields: [recordings.projectId],
    references: [projects.id],
  }),
}));

export const transcriptsRelations = relations(transcripts, ({ one, many }) => ({
  owner: one(profiles, {
    fields: [transcripts.userId],
    references: [profiles.id],
  }),
  project: one(projects, {
    fields: [transcripts.projectId],
    references: [projects.id],
  }),
  recording: one(recordings, {
    fields: [transcripts.recordingId],
    references: [recordings.id],
  }),
  corrections: many(corrections),
}));

export const correctionsRelations = relations(corrections, ({ one }) => ({
  owner: one(profiles, {
    fields: [corrections.userId],
    references: [profiles.id],
  }),
  project: one(projects, {
    fields: [corrections.projectId],
    references: [projects.id],
  }),
  transcript: one(transcripts, {
    fields: [corrections.transcriptId],
    references: [transcripts.id],
  }),
}));

export const scenesRelations = relations(scenes, ({ one }) => ({
  owner: one(profiles, {
    fields: [scenes.userId],
    references: [profiles.id],
  }),
  project: one(projects, {
    fields: [scenes.projectId],
    references: [projects.id],
  }),
}));

export const exportsRelations = relations(exportsTable, ({ one }) => ({
  owner: one(profiles, {
    fields: [exportsTable.userId],
    references: [profiles.id],
  }),
  project: one(projects, {
    fields: [exportsTable.projectId],
    references: [projects.id],
  }),
}));

export const workTasksRelations = relations(workTasks, ({ one, many }) => ({
  owner: one(profiles, {
    fields: [workTasks.userId],
    references: [profiles.id],
  }),
  reminders: many(workReminders),
}));

export const pushSubscriptionsRelations = relations(pushSubscriptions, ({ one }) => ({
  owner: one(profiles, {
    fields: [pushSubscriptions.userId],
    references: [profiles.id],
  }),
}));

export const scriptRemindersRelations = relations(scriptReminders, ({ one }) => ({
  owner: one(profiles, {
    fields: [scriptReminders.userId],
    references: [profiles.id],
  }),
  project: one(projects, {
    fields: [scriptReminders.projectId],
    references: [projects.id],
  }),
}));

export const workRemindersRelations = relations(workReminders, ({ one }) => ({
  owner: one(profiles, {
    fields: [workReminders.userId],
    references: [profiles.id],
  }),
  workTask: one(workTasks, {
    fields: [workReminders.workTaskId],
    references: [workTasks.id],
  }),
}));
