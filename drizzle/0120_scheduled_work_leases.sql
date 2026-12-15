CREATE TABLE `scheduled_work_leases` (
	`workKey` varchar(128) NOT NULL,
	`leaseId` varchar(64) NOT NULL,
	`expiresAt` timestamp NOT NULL,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `scheduled_work_leases_workKey` PRIMARY KEY(`workKey`)
);
--> statement-breakpoint
CREATE INDEX `idx_scheduled_work_leases_expires` ON `scheduled_work_leases` (`expiresAt`);