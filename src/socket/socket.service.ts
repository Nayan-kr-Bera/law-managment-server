import { Server as HttpServer } from "http";
import { Server as SocketIOServer } from "socket.io";
import { eq } from "drizzle-orm";
import JwtService from "../utils/jwtServices.js";
import db from "../db/index.js";
import supportTickets from "../db/schema/support/supportTickets.js";
import { isAllowedOrigin } from "../middleware/security.js";

let io: SocketIOServer | null = null;

interface SocketAuthUser {
  userId?: string;
  tenantId?: string;
  clientId?: string;
  portal?: string;
  isSuperAdmin?: boolean;
}

export const initSocketServer = (httpServer: HttpServer): SocketIOServer => {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (isAllowedOrigin(origin)) {
          callback(null, true);
        } else {
          callback(new Error("CORS origin not allowed"), false);
        }
      },
      methods: ["GET", "POST"],
      credentials: true,
    },
    pingTimeout: 30000,
    pingInterval: 10000,
  });

  // Authenticate every Socket.IO connection via JWT
  io.use((socket, next) => {
    try {
      const authToken =
        (socket.handshake.auth?.token as string | undefined) ||
        (socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, "") as string | undefined);

      if (!authToken) {
        return next(new Error("Authentication required"));
      }

      const decoded = JwtService.verify(authToken) as SocketAuthUser;
      socket.data.user = decoded;
      return next();
    } catch {
      return next(new Error("Invalid or expired authentication token"));
    }
  });

  io.on("connection", (socket) => {
    const authUser = (socket.data.user || {}) as SocketAuthUser;

    // Advocate, Client, or Staff Agent joins a specific ticket chat room (authorized)
    socket.on("join_ticket", async (ticketId: string) => {
      if (!ticketId) return;
      try {
        if (authUser.portal !== "admin" && !authUser.isSuperAdmin) {
          const ticket = await db.query.supportTickets.findFirst({
            where: eq(supportTickets.id, ticketId),
            columns: { id: true, tenantId: true, clientId: true },
          });
          if (!ticket) return;
          if (authUser.clientId) {
            if (ticket.clientId && String(ticket.clientId) !== String(authUser.clientId)) {
              return;
            }
          } else if (authUser.tenantId) {
            if (ticket.tenantId && String(ticket.tenantId) !== String(authUser.tenantId)) {
              return;
            }
          } else {
            return;
          }
        }
        const room = `ticket_${ticketId}`;
        socket.join(room);
      } catch {
        // Ignore invalid ticket UUIDs
      }
    });

    // Leave ticket room
    socket.on("leave_ticket", (ticketId: string) => {
      if (!ticketId) return;
      const room = `ticket_${ticketId}`;
      socket.leave(room);
    });

    // Real-time keystroke typing indicator between Advocate and Staff Agent
    socket.on(
      "ticket_typing",
      (data: { ticketId: string; senderName?: string; userName?: string; isTyping: boolean }) => {
        if (!data?.ticketId) return;
        const resolvedName = data.senderName || data.userName || "Someone";
        socket.to(`ticket_${data.ticketId}`).emit("ticket_typing", {
          ticketId: data.ticketId,
          senderName: resolvedName,
          userName: resolvedName,
          isTyping: Boolean(data.isTyping),
        });
      }
    );

    socket.on("disconnect", () => {
      // Clean up connection automatically handled by Socket.IO
    });
  });

  return io;
};

export const getIO = (): SocketIOServer | null => io;

/**
 * Broadcasts a new message directly into the ticket room in real time
 */
export const emitTicketMessage = (ticketId: string, messageData: unknown): void => {
  if (!io || !ticketId) return;
  io.to(`ticket_${ticketId}`).emit("new_ticket_message", {
    ticketId,
    message: messageData,
  });
};

/**
 * Broadcasts ticket stage/status changes (e.g. assigned, status update)
 */
export const emitTicketUpdated = (ticketId: string, updateData: unknown): void => {
  if (!io || !ticketId) return;
  io.to(`ticket_${ticketId}`).emit("ticket_updated", {
    ticketId,
    update: updateData,
  });
};

/**
 * Signals that ticket is closed, prompting clients to disconnect the socket cleanly
 */
export const emitTicketClosed = (ticketId: string): void => {
  if (!io || !ticketId) return;
  io.to(`ticket_${ticketId}`).emit("ticket_closed", { ticketId });
  // Evict all sockets from this closed ticket's room
  io.in(`ticket_${ticketId}`).socketsLeave(`ticket_${ticketId}`);
};

/**
 * Broadcasts Open India Law judgment / bare-act background sync state changes
 * so Admin Redux / RTK Query refetches fresh DB counts on completion without HTTP polling
 */
export const emitOpenLawJudgmentSyncStatus = (statusData: unknown): void => {
  if (!io) return;
  io.emit("open_law_judgment_sync", statusData);
};

export const emitOpenLawBareActSyncStatus = (statusData: unknown): void => {
  if (!io) return;
  io.emit("open_law_bare_act_sync", statusData);
};
