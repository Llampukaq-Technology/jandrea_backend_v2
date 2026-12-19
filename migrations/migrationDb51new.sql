-- Los productos ahora vienen de ERPNext (ver BASE_DE_DATOS_PRODUCTOS.md): un producto
-- nuevo no tiene fila en "Producto", y la clave foránea impediría guardarlo en favoritos.
-- SQLite no permite quitarla con ALTER TABLE: se recrea la tabla con los mismos datos.
CREATE TABLE "new_UserFavorite" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "productoId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "UserFavorite_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_UserFavorite" ("id", "userId", "productoId", "createdAt")
    SELECT "id", "userId", "productoId", "createdAt" FROM "UserFavorite";
DROP TABLE "UserFavorite";
ALTER TABLE "new_UserFavorite" RENAME TO "UserFavorite";
CREATE UNIQUE INDEX "UserFavorite_userId_productoId_key" ON "UserFavorite"("userId", "productoId");
CREATE INDEX "UserFavorite_userId_idx" ON "UserFavorite"("userId");
