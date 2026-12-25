import { describe, it, expect } from "vitest";
import { cabeceraDeNombre, S3Storage } from "./s3.js";

// Firmar una URL es local: no hace falta un servidor S3 para estas pruebas.
const base = { bucket: "medios", region: "us-east-1", accessKeyId: "clave", secretAccessKey: "secreto-de-prueba" };

describe("el nombre de un documento", () => {
  const nombre = (cabecera: string) => decodeURIComponent(cabecera.split("filename*=UTF-8''")[1]!);

  it("entra en una cabecera con cualquier carácter, y no se pierde", () => {
    // Una tilde suelta, como la manda un iPhone, y un guion largo: no se subían.
    for (const n of ["Cotizacio\u0301n – final.pdf", "año “nuevo” 🎉.docx", "50% (1)*'.xlsx", "plan.pdf"]) {
      const cabecera = cabeceraDeNombre(n);
      expect(cabecera).toMatch(/^[\x20-\x7e]+$/);
      expect(nombre(cabecera)).toBe(n);
    }
    expect(cabeceraDeNombre("Cotizacio\u0301n – \"final\".pdf")).toContain('filename="Cotizacion _ _final_.pdf"');
  });

  it("medio emoji cortado no lo tumba", () => {
    expect(nombre(cabeceraDeNombre("foto \ud83c.jpg"))).toBe("foto _.jpg");
  });
});

describe("almacén S3", () => {
  it("firma contra el endpoint cuando no hay uno público", async () => {
    const s = new S3Storage({ ...base, endpoint: "http://almacen.interno:9000" });
    const url = new URL(await s.signedUrl("media/a.jpg", 60));
    expect(url.origin).toBe("http://almacen.interno:9000");
    expect(url.pathname).toBe("/medios/media/a.jpg");
  });

  it("con endpoint público, la URL firmada sale con ese host y no con el interno", async () => {
    // Una URL firmada contra la dirección interna no la abre nadie de fuera, y
    // reescribir el host después rompe la firma: hay que firmar contra el público.
    const s = new S3Storage({
      ...base, endpoint: "http://almacen.interno:9000", publicEndpoint: "https://s3.ejemplo.com",
    });
    const url = new URL(await s.signedUrl("media/a.jpg", 60));
    expect(url.origin).toBe("https://s3.ejemplo.com");
    expect(url.pathname).toBe("/medios/media/a.jpg");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
  });
});
