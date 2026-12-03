import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  createWorkbenchLocalNote, getLocalAgentProject, getWorkbenchProject, saveLocalAgentProfile, updateWorkbenchLocalNote,
} from "./store.js";

const base = "/api/workbench/board/projects/:id/local-agent";
const projectParam = z.object({ id: z.string().uuid() });
const noteParam = projectParam.extend({ noteId: z.string().uuid() });
const profileBody = z.object({
  name: z.string().trim().max(120),
  role: z.string().trim().max(200),
  instructions: z.string().max(16_000),
}).partial().strict().refine((fields) => Object.keys(fields).length > 0, "Provide a profile field to update");
const noteFields = { title: z.string().trim().min(1).max(120), content: z.string().max(24_000) };
const createNoteBody = z.object({ ...noteFields, content: noteFields.content.default("") }).strict();
const updateNoteBody = z.object(noteFields).partial().strict()
  .refine((fields) => Object.keys(fields).length > 0, "Provide a document field to update");
const limits = { bodyLimit: 160 * 1024 };

export function registerLocalAgentProfileRoutes(app: FastifyInstance, accountKey: () => string): void {
  app.get(base, (request, reply) => {
    const { id } = projectParam.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const snapshot = getLocalAgentProject(accountKey(), id);
    if (!snapshot) return reply.code(404).send({ error: "Project not found" });
    return snapshot;
  });

  app.patch(base, limits, (request, reply) => {
    const { id } = projectParam.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const profile = saveLocalAgentProfile(accountKey(), id, profileBody.parse(request.body));
    if (!profile) return reply.code(404).send({ error: "Project not found" });
    return profile;
  });

  app.post(`${base}/notes`, limits, (request, reply) => {
    const { id } = projectParam.parse(request.params);
    const account = accountKey();
    reply.header("Cache-Control", "no-store");
    const note = createWorkbenchLocalNote(account, id, createNoteBody.parse(request.body));
    if (note) return reply.code(201).send(note);
    if (getWorkbenchProject(account, id)) return reply.code(409).send({ error: "This project has reached its local document limit" });
    return reply.code(404).send({ error: "Project not found" });
  });

  app.patch(`${base}/notes/:noteId`, limits, (request, reply) => {
    const { id, noteId } = noteParam.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const note = updateWorkbenchLocalNote(accountKey(), id, noteId, updateNoteBody.parse(request.body));
    if (!note) return reply.code(404).send({ error: "Document not found" });
    return note;
  });
}
