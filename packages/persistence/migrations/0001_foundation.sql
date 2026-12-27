-- Up Migration
-- Base privileges. Tables and functions arrive with the features that need them.

-- PostgreSQL lets everyone execute new functions by default. Relay grants each one explicitly.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

GRANT USAGE ON SCHEMA relay TO relay_api, relay_scheduler, relay_worker, relay_engine;

-- Readiness checks confirm that the migrations a process needs have been applied.
GRANT SELECT ON relay.schema_migrations TO relay_api, relay_scheduler, relay_worker;
