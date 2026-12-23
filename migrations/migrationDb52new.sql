-- Carritos compartidos: jandrea.art/carrito/<serial>. Cada pedido de la tienda
-- (Lead tipo PEDIDO, routes/pedidos.tsx) deja una copia pública de lo que
-- el cliente compró y escribió, válida 7 días.
--   serial    12 dígitos aleatorios (crypto.getRandomValues), no secuencial
--   leadId    el pedido en la tabla Lead (se gestiona en jandrea.art/leads)
--   datos     JSON con productos, precios, entrega y datos del cliente
--   expiresAt pasada esta fecha GET /pedidos/carrito/:serial responde 410
CREATE TABLE "CarritoCompartido" (
    "serial" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "datos" TEXT NOT NULL,
    "createdAt" TEXT NOT NULL,
    "expiresAt" TEXT NOT NULL
);
CREATE INDEX "CarritoCompartido_leadId_idx" ON "CarritoCompartido"("leadId");
CREATE INDEX "CarritoCompartido_expiresAt_idx" ON "CarritoCompartido"("expiresAt");
