// 兼容门面：通过注入创建便签路由
import { NotesUseCases } from '../contexts/notes/application/notes-use-cases.js'
import { SqliteNotesRepository } from '../contexts/notes/infrastructure/sqlite-notes-repository.js'
import { createNotesRoute } from '../contexts/notes/interfaces/http/notes-route.js'

export const notesRoute = createNotesRoute(new NotesUseCases(new SqliteNotesRepository()))
