/* global SwaggerUIBundle */
SwaggerUIBundle({
  url: "/openapi.json",
  dom_id: "#docs",
  tryItOutEnabled: true,
  displayRequestDuration: true,
  // Otherwise it sends the address of this site to a service of Swagger's.
  validatorUrl: null,
});
