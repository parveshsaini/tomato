/* global SwaggerUIBundle */
import { showMenu } from "./shell.js";

showMenu("/playground");
SwaggerUIBundle({
  url: "/openapi.json",
  dom_id: "#playground",
  tryItOutEnabled: true,
  displayRequestDuration: true,
  // Otherwise it sends the address of this site to a service of Swagger's.
  validatorUrl: null,
});
