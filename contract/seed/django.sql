--
-- PostgreSQL database dump
--

\restrict djangofixture

-- Dumped from database version 18.7
-- Dumped by pg_dump version 18.7

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: procrastinate_job_event_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.procrastinate_job_event_type AS ENUM (
    'deferred',
    'started',
    'deferred_for_retry',
    'failed',
    'succeeded',
    'cancelled',
    'abort_requested',
    'aborted',
    'scheduled',
    'retried'
);


--
-- Name: procrastinate_job_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.procrastinate_job_status AS ENUM (
    'todo',
    'doing',
    'succeeded',
    'failed',
    'cancelled',
    'aborting',
    'aborted'
);


--
-- Name: procrastinate_job_to_defer_v1; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.procrastinate_job_to_defer_v1 AS (
	queue_name character varying,
	task_name character varying,
	priority integer,
	lock text,
	queueing_lock text,
	args jsonb,
	scheduled_at timestamp with time zone
);


--
-- Name: procrastinate_cancel_job_v1(bigint, boolean, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_cancel_job_v1(job_id bigint, abort boolean, delete_job boolean) RETURNS bigint
    LANGUAGE plpgsql
    AS $$
DECLARE
    _job_id bigint;
BEGIN
    IF delete_job THEN
        DELETE FROM procrastinate_jobs
        WHERE id = job_id AND status = 'todo'
        RETURNING id INTO _job_id;
    END IF;
    IF _job_id IS NULL THEN
        IF abort THEN
            UPDATE procrastinate_jobs
            SET abort_requested = true,
                status = CASE status
                    WHEN 'todo' THEN 'cancelled'::procrastinate_job_status ELSE status
                END
            WHERE id = job_id AND status IN ('todo', 'doing')
            RETURNING id INTO _job_id;
        ELSE
            UPDATE procrastinate_jobs
            SET status = 'cancelled'::procrastinate_job_status
            WHERE id = job_id AND status = 'todo'
            RETURNING id INTO _job_id;
        END IF;
    END IF;
    RETURN _job_id;
END;
$$;


--
-- Name: procrastinate_defer_jobs_v1(public.procrastinate_job_to_defer_v1[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_defer_jobs_v1(jobs public.procrastinate_job_to_defer_v1[]) RETURNS bigint[]
    LANGUAGE plpgsql
    AS $$
DECLARE
    job_ids bigint[];
BEGIN
    WITH inserted_jobs AS (
        INSERT INTO procrastinate_jobs (queue_name, task_name, priority, lock, queueing_lock, args, scheduled_at)
        SELECT (job).queue_name,
               (job).task_name,
               (job).priority,
               (job).lock,
               (job).queueing_lock,
               (job).args,
               (job).scheduled_at
        FROM unnest(jobs) AS job
        RETURNING id
    )
    SELECT array_agg(id) FROM inserted_jobs INTO job_ids;

    RETURN job_ids;
END;
$$;


--
-- Name: procrastinate_defer_periodic_job_v2(character varying, character varying, character varying, character varying, integer, character varying, bigint, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_defer_periodic_job_v2(_queue_name character varying, _lock character varying, _queueing_lock character varying, _task_name character varying, _priority integer, _periodic_id character varying, _defer_timestamp bigint, _args jsonb) RETURNS bigint
    LANGUAGE plpgsql
    AS $$
DECLARE
	_job_id bigint;
	_defer_id bigint;
BEGIN
    INSERT
        INTO procrastinate_periodic_defers (task_name, periodic_id, defer_timestamp)
        VALUES (_task_name, _periodic_id, _defer_timestamp)
        ON CONFLICT DO NOTHING
        RETURNING id into _defer_id;

    IF _defer_id IS NULL THEN
        RETURN NULL;
    END IF;

    UPDATE procrastinate_periodic_defers
        SET job_id = (
            SELECT COALESCE((
                SELECT unnest(procrastinate_defer_jobs_v1(
                    ARRAY[
                        ROW(
                            _queue_name,
                            _task_name,
                            _priority,
                            _lock,
                            _queueing_lock,
                            _args,
                            NULL::timestamptz
                        )
                    ]::procrastinate_job_to_defer_v1[]
                ))
            ), NULL)
        )
        WHERE id = _defer_id
        RETURNING job_id INTO _job_id;

    DELETE
        FROM procrastinate_periodic_defers
        USING (
            SELECT id
            FROM procrastinate_periodic_defers
            WHERE procrastinate_periodic_defers.task_name = _task_name
            AND procrastinate_periodic_defers.periodic_id = _periodic_id
            AND procrastinate_periodic_defers.defer_timestamp < _defer_timestamp
            ORDER BY id
            FOR UPDATE
        ) to_delete
        WHERE procrastinate_periodic_defers.id = to_delete.id;

    RETURN _job_id;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: procrastinate_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.procrastinate_jobs (
    id bigint NOT NULL,
    queue_name character varying(128) NOT NULL,
    task_name character varying(128) NOT NULL,
    lock text,
    args jsonb DEFAULT '{}'::jsonb NOT NULL,
    status public.procrastinate_job_status DEFAULT 'todo'::public.procrastinate_job_status NOT NULL,
    scheduled_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    queueing_lock text,
    priority integer DEFAULT 0 NOT NULL,
    abort_requested boolean DEFAULT false NOT NULL,
    worker_id bigint,
    CONSTRAINT check_not_todo_abort_requested CHECK ((NOT ((status = 'todo'::public.procrastinate_job_status) AND (abort_requested = true))))
);


--
-- Name: procrastinate_fetch_job_v2(character varying[], bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_fetch_job_v2(target_queue_names character varying[], p_worker_id bigint) RETURNS public.procrastinate_jobs
    LANGUAGE plpgsql
    AS $$
DECLARE
	found_jobs procrastinate_jobs;
BEGIN
    WITH candidate AS (
        SELECT jobs.*
            FROM procrastinate_jobs AS jobs
            WHERE
                -- reject the job if its lock has earlier or higher priority jobs
                NOT EXISTS (
                    SELECT 1
                        FROM procrastinate_jobs AS other_jobs
                        WHERE
                            jobs.lock IS NOT NULL
                            AND other_jobs.lock = jobs.lock
                            AND (
                                -- job with same lock is already running
                                other_jobs.status = 'doing'
                                OR
                                -- job with same lock is waiting and has higher priority (or same priority but was queued first)
                                (
                                    other_jobs.status = 'todo'
                                    AND (
                                        other_jobs.priority > jobs.priority
                                        OR (
                                        other_jobs.priority = jobs.priority
                                        AND other_jobs.id < jobs.id
                                        )
                                    )
                                )
                            )
                )
                AND jobs.status = 'todo'
                AND (target_queue_names IS NULL OR jobs.queue_name = ANY( target_queue_names ))
                AND (jobs.scheduled_at IS NULL OR jobs.scheduled_at <= now())
            ORDER BY jobs.priority DESC, jobs.id ASC LIMIT 1
            FOR UPDATE OF jobs SKIP LOCKED
    )
    UPDATE procrastinate_jobs
        SET status = 'doing', worker_id = p_worker_id
        FROM candidate
        WHERE procrastinate_jobs.id = candidate.id
        RETURNING procrastinate_jobs.* INTO found_jobs;

 RETURN found_jobs;
END;
$$;


--
-- Name: procrastinate_finish_job_v1(bigint, public.procrastinate_job_status, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_finish_job_v1(job_id bigint, end_status public.procrastinate_job_status, delete_job boolean) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    _job_id bigint;
BEGIN
    IF end_status NOT IN ('succeeded', 'failed', 'aborted') THEN
        RAISE 'End status should be either "succeeded", "failed" or "aborted" (job id: %)', job_id;
    END IF;
    IF delete_job THEN
        DELETE FROM procrastinate_jobs
        WHERE id = job_id AND status IN ('todo', 'doing')
        RETURNING id INTO _job_id;
    ELSE
        UPDATE procrastinate_jobs
        SET status = end_status,
            abort_requested = false,
            attempts = CASE status
                WHEN 'doing' THEN attempts + 1 ELSE attempts
            END
        WHERE id = job_id AND status IN ('todo', 'doing')
        RETURNING id INTO _job_id;
    END IF;
    IF _job_id IS NULL THEN
        RAISE 'Job was not found or not in "doing" or "todo" status (job id: %)', job_id;
    END IF;
END;
$$;


--
-- Name: procrastinate_notify_queue_abort_job_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_notify_queue_abort_job_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    payload TEXT;
BEGIN
    SELECT json_build_object('type', 'abort_job_requested', 'job_id', NEW.id)::text INTO payload;
	PERFORM pg_notify('procrastinate_queue_v1#' || NEW.queue_name, payload);
	PERFORM pg_notify('procrastinate_any_queue_v1', payload);
	RETURN NEW;
END;
$$;


--
-- Name: procrastinate_notify_queue_job_inserted_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_notify_queue_job_inserted_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    payload TEXT;
BEGIN
    SELECT json_build_object('type', 'job_inserted', 'job_id', NEW.id)::text INTO payload;
	PERFORM pg_notify('procrastinate_queue_v1#' || NEW.queue_name, payload);
	PERFORM pg_notify('procrastinate_any_queue_v1', payload);
	RETURN NEW;
END;
$$;


--
-- Name: procrastinate_prune_stalled_workers_v1(double precision); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_prune_stalled_workers_v1(seconds_since_heartbeat double precision) RETURNS TABLE(worker_id bigint)
    LANGUAGE plpgsql
    AS $$
BEGIN
    RETURN QUERY
    DELETE FROM procrastinate_workers
    WHERE last_heartbeat < NOW() - (seconds_since_heartbeat || 'SECOND')::INTERVAL
    RETURNING procrastinate_workers.id;
END;
$$;


--
-- Name: procrastinate_register_worker_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_register_worker_v1() RETURNS TABLE(worker_id bigint)
    LANGUAGE plpgsql
    AS $$
BEGIN
    RETURN QUERY
    INSERT INTO procrastinate_workers DEFAULT VALUES
    RETURNING procrastinate_workers.id;
END;
$$;


--
-- Name: procrastinate_retry_job_v1(bigint, timestamp with time zone, integer, character varying, character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_retry_job_v1(job_id bigint, retry_at timestamp with time zone, new_priority integer, new_queue_name character varying, new_lock character varying) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    _job_id bigint;
    _abort_requested boolean;
BEGIN
    SELECT abort_requested FROM procrastinate_jobs
    WHERE id = job_id AND status = 'doing'
    FOR UPDATE
    INTO _abort_requested;
    IF _abort_requested THEN
        UPDATE procrastinate_jobs
        SET status = 'failed'::procrastinate_job_status
        WHERE id = job_id AND status = 'doing'
        RETURNING id INTO _job_id;
    ELSE
        UPDATE procrastinate_jobs
        SET status = 'todo'::procrastinate_job_status,
            attempts = attempts + 1,
            scheduled_at = retry_at,
            priority = COALESCE(new_priority, priority),
            queue_name = COALESCE(new_queue_name, queue_name),
            lock = COALESCE(new_lock, lock)
        WHERE id = job_id AND status = 'doing'
        RETURNING id INTO _job_id;
    END IF;

    IF _job_id IS NULL THEN
        RAISE 'Job was not found or not in "doing" status (job id: %)', job_id;
    END IF;
END;
$$;


--
-- Name: procrastinate_retry_job_v2(bigint, timestamp with time zone, integer, character varying, character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_retry_job_v2(job_id bigint, retry_at timestamp with time zone, new_priority integer, new_queue_name character varying, new_lock character varying) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    _job_id bigint;
    _abort_requested boolean;
    _current_status procrastinate_job_status;
BEGIN
    SELECT status, abort_requested FROM procrastinate_jobs
    WHERE id = job_id AND status IN ('doing', 'failed')
    FOR UPDATE
    INTO _current_status, _abort_requested;
    IF _current_status = 'doing' AND _abort_requested THEN
        UPDATE procrastinate_jobs
        SET status = 'failed'::procrastinate_job_status
        WHERE id = job_id AND status = 'doing'
        RETURNING id INTO _job_id;
    ELSE
        UPDATE procrastinate_jobs
        SET status = 'todo'::procrastinate_job_status,
            attempts = attempts + 1,
            scheduled_at = retry_at,
            priority = COALESCE(new_priority, priority),
            queue_name = COALESCE(new_queue_name, queue_name),
            lock = COALESCE(new_lock, lock)
        WHERE id = job_id AND status IN ('doing', 'failed')
        RETURNING id INTO _job_id;
    END IF;

    IF _job_id IS NULL THEN
        RAISE 'Job was not found or has an invalid status to retry (job id: %)', job_id;
    END IF;

END;
$$;


--
-- Name: procrastinate_trigger_abort_requested_events_procedure_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_trigger_abort_requested_events_procedure_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO procrastinate_events(job_id, type)
        VALUES (NEW.id, 'abort_requested'::procrastinate_job_event_type);
    RETURN NEW;
END;
$$;


--
-- Name: procrastinate_trigger_function_scheduled_events_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_trigger_function_scheduled_events_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO procrastinate_events(job_id, type, at)
        VALUES (NEW.id, 'scheduled'::procrastinate_job_event_type, NEW.scheduled_at);

	RETURN NEW;
END;
$$;


--
-- Name: procrastinate_trigger_function_status_events_insert_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_trigger_function_status_events_insert_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO procrastinate_events(job_id, type)
        VALUES (NEW.id, 'deferred'::procrastinate_job_event_type);
	RETURN NEW;
END;
$$;


--
-- Name: procrastinate_trigger_function_status_events_update_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_trigger_function_status_events_update_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    WITH t AS (
        SELECT CASE
            WHEN OLD.status = 'todo'::procrastinate_job_status
                AND NEW.status = 'doing'::procrastinate_job_status
                THEN 'started'::procrastinate_job_event_type
            WHEN OLD.status = 'doing'::procrastinate_job_status
                AND NEW.status = 'todo'::procrastinate_job_status
                THEN 'deferred_for_retry'::procrastinate_job_event_type
            WHEN OLD.status = 'doing'::procrastinate_job_status
                AND NEW.status = 'failed'::procrastinate_job_status
                THEN 'failed'::procrastinate_job_event_type
            WHEN OLD.status = 'doing'::procrastinate_job_status
                AND NEW.status = 'succeeded'::procrastinate_job_status
                THEN 'succeeded'::procrastinate_job_event_type
            WHEN OLD.status = 'todo'::procrastinate_job_status
                AND (
                    NEW.status = 'cancelled'::procrastinate_job_status
                    OR NEW.status = 'failed'::procrastinate_job_status
                    OR NEW.status = 'succeeded'::procrastinate_job_status
                )
                THEN 'cancelled'::procrastinate_job_event_type
            WHEN OLD.status = 'doing'::procrastinate_job_status
                AND NEW.status = 'aborted'::procrastinate_job_status
                THEN 'aborted'::procrastinate_job_event_type
            WHEN OLD.status = 'failed'::procrastinate_job_status
                AND NEW.status = 'todo'::procrastinate_job_status
                THEN 'retried'::procrastinate_job_event_type
            ELSE NULL
        END as event_type
    )
    INSERT INTO procrastinate_events(job_id, type)
        SELECT NEW.id, t.event_type
        FROM t
        WHERE t.event_type IS NOT NULL;
	RETURN NEW;
END;
$$;


--
-- Name: procrastinate_unlink_periodic_defers_v1(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_unlink_periodic_defers_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE procrastinate_periodic_defers
    SET job_id = NULL
    WHERE job_id = OLD.id;
    RETURN OLD;
END;
$$;


--
-- Name: procrastinate_unregister_worker_v1(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_unregister_worker_v1(worker_id bigint) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    DELETE FROM procrastinate_workers
    WHERE id = worker_id;
END;
$$;


--
-- Name: procrastinate_update_heartbeat_v1(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.procrastinate_update_heartbeat_v1(worker_id bigint) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE procrastinate_workers
    SET last_heartbeat = NOW()
    WHERE id = worker_id;
END;
$$;


--
-- Name: appsettings_applicationsettings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.appsettings_applicationsettings (
    id smallint NOT NULL,
    sections jsonb NOT NULL,
    CONSTRAINT application_settings_singleton CHECK ((id = 1)),
    CONSTRAINT appsettings_applicationsettings_id_check CHECK ((id >= 0))
);


--
-- Name: auth_group; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_group (
    id integer NOT NULL,
    name character varying(150) NOT NULL
);


--
-- Name: auth_group_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.auth_group ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.auth_group_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: auth_group_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_group_permissions (
    id bigint NOT NULL,
    group_id integer NOT NULL,
    permission_id integer NOT NULL
);


--
-- Name: auth_group_permissions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.auth_group_permissions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.auth_group_permissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: auth_permission; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_permission (
    id integer NOT NULL,
    name character varying(255) NOT NULL,
    content_type_id integer NOT NULL,
    codename character varying(100) NOT NULL
);


--
-- Name: auth_permission_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.auth_permission ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.auth_permission_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: authtoken_token; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.authtoken_token (
    key character varying(40) NOT NULL,
    created timestamp with time zone NOT NULL,
    user_id bigint NOT NULL
);


--
-- Name: channel_channel; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_channel (
    id character varying(64) NOT NULL,
    name text NOT NULL,
    description text,
    active boolean NOT NULL,
    subscribed boolean NOT NULL,
    last_refresh bigint NOT NULL,
    overrides jsonb NOT NULL,
    metadata jsonb NOT NULL,
    next_subscription_check timestamp with time zone,
    subscription_schedule jsonb NOT NULL,
    check_generation bigint NOT NULL,
    check_policy character varying(128) NOT NULL,
    CONSTRAINT channel_channel_check_generation_check CHECK ((check_generation >= 0))
);


--
-- Name: channel_channelfollow; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_channelfollow (
    id bigint NOT NULL,
    created_at timestamp with time zone NOT NULL,
    account_id bigint NOT NULL,
    channel_id character varying(64) NOT NULL
);


--
-- Name: channel_channelfollow_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.channel_channelfollow ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.channel_channelfollow_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: channel_channelrequest; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_channelrequest (
    id bigint NOT NULL,
    channel_id character varying(64),
    url character varying(300) NOT NULL,
    status character varying(16) NOT NULL,
    reason character varying(500) NOT NULL,
    created_at timestamp with time zone NOT NULL,
    decided_at timestamp with time zone,
    followed_at timestamp with time zone,
    decided_by_id bigint,
    requested_by_id bigint NOT NULL,
    preset character varying(16),
    preset_size integer,
    CONSTRAINT channel_channelrequest_preset_size_check CHECK ((preset_size >= 0))
);


--
-- Name: channel_channelrequest_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.channel_channelrequest ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.channel_channelrequest_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: channel_channelrequest_requesters; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.channel_channelrequest_requesters (
    id bigint NOT NULL,
    channelrequest_id bigint NOT NULL,
    account_id bigint NOT NULL
);


--
-- Name: channel_channelrequest_requesters_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.channel_channelrequest_requesters ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.channel_channelrequest_requesters_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: common_queueentry; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.common_queueentry (
    id bigint NOT NULL,
    queue text NOT NULL,
    value text NOT NULL,
    "position" bigint NOT NULL,
    claimed_until timestamp with time zone,
    claimed_by uuid
);


--
-- Name: common_queueentry_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.common_queueentry ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.common_queueentry_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: common_runtimequeuestate; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.common_runtimequeuestate (
    queue text NOT NULL,
    next_position bigint NOT NULL
);


--
-- Name: common_runtimevalue; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.common_runtimevalue (
    key text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone
);


--
-- Name: django_admin_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_admin_log (
    id integer NOT NULL,
    action_time timestamp with time zone NOT NULL,
    object_id text,
    object_repr character varying(200) NOT NULL,
    action_flag smallint NOT NULL,
    change_message text NOT NULL,
    content_type_id integer,
    user_id bigint NOT NULL,
    CONSTRAINT django_admin_log_action_flag_check CHECK ((action_flag >= 0))
);


--
-- Name: django_admin_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.django_admin_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.django_admin_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: django_content_type; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_content_type (
    id integer NOT NULL,
    app_label character varying(100) NOT NULL,
    model character varying(100) NOT NULL
);


--
-- Name: django_content_type_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.django_content_type ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.django_content_type_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: django_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_migrations (
    id bigint NOT NULL,
    app character varying(255) NOT NULL,
    name character varying(255) NOT NULL,
    applied timestamp with time zone NOT NULL
);


--
-- Name: django_migrations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.django_migrations ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.django_migrations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: django_session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_session (
    session_key character varying(40) NOT NULL,
    session_data text NOT NULL,
    expire_date timestamp with time zone NOT NULL
);


--
-- Name: download_download; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.download_download (
    id character varying(64) NOT NULL,
    channel_id character varying(64) NOT NULL,
    title text NOT NULL,
    status character varying(32) NOT NULL,
    video_type character varying(16) NOT NULL,
    "timestamp" bigint NOT NULL,
    metadata jsonb NOT NULL
);


--
-- Name: playlist_playlist; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.playlist_playlist (
    id character varying(128) NOT NULL,
    name text NOT NULL,
    description text,
    channel_id character varying(64) NOT NULL,
    channel_name text NOT NULL,
    active boolean NOT NULL,
    subscribed boolean NOT NULL,
    sort_order character varying(16) NOT NULL,
    playlist_type character varying(16) NOT NULL,
    last_refresh bigint NOT NULL,
    metadata jsonb NOT NULL
);


--
-- Name: playlist_playlistentry; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.playlist_playlistentry (
    id bigint NOT NULL,
    video_id character varying(64) NOT NULL,
    "position" integer NOT NULL,
    title text NOT NULL,
    uploader text,
    playlist_id character varying(128) NOT NULL,
    CONSTRAINT playlist_playlistentry_position_check CHECK (("position" >= 0))
);


--
-- Name: playlist_playlistentry_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.playlist_playlistentry ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.playlist_playlistentry_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: procrastinate_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.procrastinate_events (
    id bigint NOT NULL,
    job_id bigint NOT NULL,
    type public.procrastinate_job_event_type,
    at timestamp with time zone DEFAULT now()
);


--
-- Name: procrastinate_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.procrastinate_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: procrastinate_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.procrastinate_events_id_seq OWNED BY public.procrastinate_events.id;


--
-- Name: procrastinate_jobs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.procrastinate_jobs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: procrastinate_jobs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.procrastinate_jobs_id_seq OWNED BY public.procrastinate_jobs.id;


--
-- Name: procrastinate_periodic_defers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.procrastinate_periodic_defers (
    id bigint NOT NULL,
    task_name character varying(128) NOT NULL,
    defer_timestamp bigint,
    job_id bigint,
    periodic_id character varying(128) DEFAULT ''::character varying NOT NULL
);


--
-- Name: procrastinate_periodic_defers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.procrastinate_periodic_defers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: procrastinate_periodic_defers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.procrastinate_periodic_defers_id_seq OWNED BY public.procrastinate_periodic_defers.id;


--
-- Name: procrastinate_workers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.procrastinate_workers (
    id bigint NOT NULL,
    last_heartbeat timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: procrastinate_workers_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.procrastinate_workers ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.procrastinate_workers_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: task_customperiodictask; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_customperiodictask (
    id bigint NOT NULL,
    name character varying(128) NOT NULL,
    schedule character varying(128) NOT NULL,
    task_config jsonb NOT NULL,
    last_run_at timestamp with time zone
);


--
-- Name: task_customperiodictask_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.task_customperiodictask ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.task_customperiodictask_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: task_jobstate; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_jobstate (
    id bigint NOT NULL,
    task_id character varying(64) NOT NULL,
    name character varying(128) NOT NULL,
    status character varying(16) NOT NULL,
    result text,
    traceback text,
    date_done timestamp with time zone,
    command character varying(16),
    progress jsonb,
    interruptions smallint NOT NULL,
    CONSTRAINT task_jobstate_interruptions_check CHECK ((interruptions >= 0))
);


--
-- Name: task_jobstate_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.task_jobstate ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.task_jobstate_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: task_notificationurl; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_notificationurl (
    id bigint NOT NULL,
    task_name character varying(128) NOT NULL,
    url text NOT NULL
);


--
-- Name: task_notificationurl_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.task_notificationurl ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.task_notificationurl_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_account; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_account (
    id bigint NOT NULL,
    password character varying(128) NOT NULL,
    last_login timestamp with time zone,
    is_superuser boolean NOT NULL,
    name character varying(150) NOT NULL,
    is_staff boolean NOT NULL
);


--
-- Name: user_account_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_account_groups (
    id bigint NOT NULL,
    account_id bigint NOT NULL,
    group_id integer NOT NULL
);


--
-- Name: user_account_groups_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.user_account_groups ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.user_account_groups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_account_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.user_account ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.user_account_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_account_user_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_account_user_permissions (
    id bigint NOT NULL,
    account_id bigint NOT NULL,
    permission_id integer NOT NULL
);


--
-- Name: user_account_user_permissions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.user_account_user_permissions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.user_account_user_permissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_federatedidentity; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_federatedidentity (
    id bigint NOT NULL,
    issuer character varying(512) NOT NULL,
    subject character varying(255) NOT NULL,
    account_id bigint NOT NULL
);


--
-- Name: user_federatedidentity_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.user_federatedidentity ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.user_federatedidentity_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: user_oidctransaction; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_oidctransaction (
    state_hash character varying(64) NOT NULL,
    session_key character varying(40) NOT NULL,
    created_at timestamp with time zone NOT NULL
);


--
-- Name: user_usersettings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_usersettings (
    account_id bigint NOT NULL,
    "values" jsonb NOT NULL
);


--
-- Name: video_subtitlefragment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_subtitlefragment (
    id bigint NOT NULL,
    language character varying(32) NOT NULL,
    source character varying(32) NOT NULL,
    "position" integer NOT NULL,
    start double precision NOT NULL,
    "end" double precision NOT NULL,
    text text NOT NULL,
    metadata jsonb NOT NULL,
    video_id character varying(64) NOT NULL,
    CONSTRAINT video_subtitlefragment_position_check CHECK (("position" >= 0))
);


--
-- Name: video_subtitlefragment_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.video_subtitlefragment ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.video_subtitlefragment_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: video_video; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_video (
    id character varying(64) NOT NULL,
    title text NOT NULL,
    description text,
    published timestamp with time zone,
    downloaded_at timestamp with time zone,
    last_refresh bigint NOT NULL,
    video_type character varying(16) NOT NULL,
    active boolean NOT NULL,
    duration double precision NOT NULL,
    media_url text NOT NULL,
    media_size bigint NOT NULL,
    tags jsonb NOT NULL,
    metadata jsonb NOT NULL,
    channel_id character varying(64) NOT NULL,
    availability_checked_at timestamp with time zone,
    podcast boolean NOT NULL
);


--
-- Name: video_videowatch; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.video_videowatch (
    id bigint NOT NULL,
    watched_at bigint NOT NULL,
    account_id bigint NOT NULL,
    video_id character varying(64) NOT NULL
);


--
-- Name: video_videowatch_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.video_videowatch ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.video_videowatch_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: procrastinate_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_events ALTER COLUMN id SET DEFAULT nextval('public.procrastinate_events_id_seq'::regclass);


--
-- Name: procrastinate_jobs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_jobs ALTER COLUMN id SET DEFAULT nextval('public.procrastinate_jobs_id_seq'::regclass);


--
-- Name: procrastinate_periodic_defers id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_periodic_defers ALTER COLUMN id SET DEFAULT nextval('public.procrastinate_periodic_defers_id_seq'::regclass);


--
-- Data for Name: appsettings_applicationsettings; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.appsettings_applicationsettings (id, sections) FROM stdin;
1	{"downloads": {"format": null, "subtitle": null, "format_sort": null, "limit_speed": null, "cookie_import": false, "sleep_interval": 10, "subtitle_index": false, "subtitle_source": null, "pot_provider_url": null, "throttledratelimit": null, "integrate_sponsorblock": false}, "application": {"enable_cast": false}, "subscriptions": {"auto_start": false, "channel_size": 50, "default_preset": "keep_latest", "live_channel_size": 50, "podcast_detection": false, "default_keep_latest": 30, "shorts_channel_size": 50}}
\.


--
-- Data for Name: auth_group; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.auth_group (id, name) FROM stdin;
\.


--
-- Data for Name: auth_group_permissions; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.auth_group_permissions (id, group_id, permission_id) FROM stdin;
\.


--
-- Data for Name: auth_permission; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.auth_permission (id, name, content_type_id, codename) FROM stdin;
1	Can add procrastinate event	1	add_procrastinateevent
2	Can change procrastinate event	1	change_procrastinateevent
3	Can delete procrastinate event	1	delete_procrastinateevent
4	Can view procrastinate event	1	view_procrastinateevent
5	Can add procrastinate job	2	add_procrastinatejob
6	Can change procrastinate job	2	change_procrastinatejob
7	Can delete procrastinate job	2	delete_procrastinatejob
8	Can view procrastinate job	2	view_procrastinatejob
9	Can add procrastinate periodic defer	3	add_procrastinateperiodicdefer
10	Can change procrastinate periodic defer	3	change_procrastinateperiodicdefer
11	Can delete procrastinate periodic defer	3	delete_procrastinateperiodicdefer
12	Can view procrastinate periodic defer	3	view_procrastinateperiodicdefer
13	Can add procrastinate worker	4	add_procrastinateworker
14	Can change procrastinate worker	4	change_procrastinateworker
15	Can delete procrastinate worker	4	delete_procrastinateworker
16	Can view procrastinate worker	4	view_procrastinateworker
17	Can add log entry	5	add_logentry
18	Can change log entry	5	change_logentry
19	Can delete log entry	5	delete_logentry
20	Can view log entry	5	view_logentry
21	Can add permission	7	add_permission
22	Can change permission	7	change_permission
23	Can delete permission	7	delete_permission
24	Can view permission	7	view_permission
25	Can add group	6	add_group
26	Can change group	6	change_group
27	Can delete group	6	delete_group
28	Can view group	6	view_group
29	Can add content type	8	add_contenttype
30	Can change content type	8	change_contenttype
31	Can delete content type	8	delete_contenttype
32	Can view content type	8	view_contenttype
33	Can add session	9	add_session
34	Can change session	9	change_session
35	Can delete session	9	delete_session
36	Can view session	9	view_session
37	Can add Token	10	add_token
38	Can change Token	10	change_token
39	Can delete Token	10	delete_token
40	Can view Token	10	view_token
41	Can add Token	11	add_tokenproxy
42	Can change Token	11	change_tokenproxy
43	Can delete Token	11	delete_tokenproxy
44	Can view Token	11	view_tokenproxy
45	Can add runtime value	14	add_runtimevalue
46	Can change runtime value	14	change_runtimevalue
47	Can delete runtime value	14	delete_runtimevalue
48	Can view runtime value	14	view_runtimevalue
49	Can add runtime queue state	13	add_runtimequeuestate
50	Can change runtime queue state	13	change_runtimequeuestate
51	Can delete runtime queue state	13	delete_runtimequeuestate
52	Can view runtime queue state	13	view_runtimequeuestate
53	Can add queue entry	12	add_queueentry
54	Can change queue entry	12	change_queueentry
55	Can delete queue entry	12	delete_queueentry
56	Can view queue entry	12	view_queueentry
57	Can add video	16	add_video
58	Can change video	16	change_video
59	Can delete video	16	delete_video
60	Can view video	16	view_video
61	Can add subtitle fragment	15	add_subtitlefragment
62	Can change subtitle fragment	15	change_subtitlefragment
63	Can delete subtitle fragment	15	delete_subtitlefragment
64	Can view subtitle fragment	15	view_subtitlefragment
65	Can add video watch	17	add_videowatch
66	Can change video watch	17	change_videowatch
67	Can delete video watch	17	delete_videowatch
68	Can view video watch	17	view_videowatch
69	Can add channel	18	add_channel
70	Can change channel	18	change_channel
71	Can delete channel	18	delete_channel
72	Can view channel	18	view_channel
73	Can add channel follow	19	add_channelfollow
74	Can change channel follow	19	change_channelfollow
75	Can delete channel follow	19	delete_channelfollow
76	Can view channel follow	19	view_channelfollow
77	Can add channel request	20	add_channelrequest
78	Can change channel request	20	change_channelrequest
79	Can delete channel request	20	delete_channelrequest
80	Can view channel request	20	view_channelrequest
81	Can add playlist	21	add_playlist
82	Can change playlist	21	change_playlist
83	Can delete playlist	21	delete_playlist
84	Can view playlist	21	view_playlist
85	Can add playlist entry	22	add_playlistentry
86	Can change playlist entry	22	change_playlistentry
87	Can delete playlist entry	22	delete_playlistentry
88	Can view playlist entry	22	view_playlistentry
89	Can add download	23	add_download
90	Can change download	23	change_download
91	Can delete download	23	delete_download
92	Can view download	23	view_download
93	Can add custom periodic task	24	add_customperiodictask
94	Can change custom periodic task	24	change_customperiodictask
95	Can delete custom periodic task	24	delete_customperiodictask
96	Can view custom periodic task	24	view_customperiodictask
97	Can add notification url	26	add_notificationurl
98	Can change notification url	26	change_notificationurl
99	Can delete notification url	26	delete_notificationurl
100	Can view notification url	26	view_notificationurl
101	Can add job state	25	add_jobstate
102	Can change job state	25	change_jobstate
103	Can delete job state	25	delete_jobstate
104	Can view job state	25	view_jobstate
105	Can add application settings	27	add_applicationsettings
106	Can change application settings	27	change_applicationsettings
107	Can delete application settings	27	delete_applicationsettings
108	Can view application settings	27	view_applicationsettings
109	Can add account	28	add_account
110	Can change account	28	change_account
111	Can delete account	28	delete_account
112	Can view account	28	view_account
113	Can add user settings	31	add_usersettings
114	Can change user settings	31	change_usersettings
115	Can delete user settings	31	delete_usersettings
116	Can view user settings	31	view_usersettings
117	Can add oidc transaction	30	add_oidctransaction
118	Can change oidc transaction	30	change_oidctransaction
119	Can delete oidc transaction	30	delete_oidctransaction
120	Can view oidc transaction	30	view_oidctransaction
121	Can add federated identity	29	add_federatedidentity
122	Can change federated identity	29	change_federatedidentity
123	Can delete federated identity	29	delete_federatedidentity
124	Can view federated identity	29	view_federatedidentity
\.


--
-- Data for Name: authtoken_token; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.authtoken_token (key, created, user_id) FROM stdin;
contract0admin0token00000000000000000000	2026-01-01 01:00:00+01	1
contract0viewer0token0000000000000000000	2026-01-01 01:00:00+01	1001
\.


--
-- Data for Name: channel_channel; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.channel_channel (id, name, description, active, subscribed, last_refresh, overrides, metadata, next_subscription_check, subscription_schedule, check_generation, check_policy) FROM stdin;
UCcontractAAAAAAAAAAAAAA	Contract Channel A	First channel of the contract seed.	t	t	1767225600	{}	{"channel_tabs": ["videos", "shorts"], "channel_tags": ["contract", "alpha"], "channel_views": 1000, "channel_thumb_url": "https://example.com/a-thumb.jpg", "channel_tvart_url": "https://example.com/a-tvart.jpg", "channel_banner_url": "https://example.com/a-banner.jpg"}	2099-01-01 01:00:00+01	{}	0	inherit
UCcontractBBBBBBBBBBBBBB	Contract Channel B	\N	t	f	1767225600	{"rolling_window_size": 5}	{"channel_tabs": ["videos"], "channel_tags": [], "channel_views": 10, "channel_thumb_url": "https://example.com/b-thumb.jpg", "channel_tvart_url": false, "channel_banner_url": false}	\N	{}	0	inherit
\.


--
-- Data for Name: channel_channelfollow; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.channel_channelfollow (id, created_at, account_id, channel_id) FROM stdin;
1	2026-01-01 01:00:00+01	1	UCcontractAAAAAAAAAAAAAA
2	2026-01-01 01:00:00+01	1	UCcontractBBBBBBBBBBBBBB
3	2026-01-01 01:00:00+01	1001	UCcontractAAAAAAAAAAAAAA
\.


--
-- Data for Name: channel_channelrequest; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.channel_channelrequest (id, channel_id, url, status, reason, created_at, decided_at, followed_at, decided_by_id, requested_by_id, preset, preset_size) FROM stdin;
1	UCcontractRequest0000001	https://www.youtube.com/channel/UCcontractRequest0000001	pending		2026-01-01 01:00:00+01	\N	\N	\N	1001	\N	\N
\.


--
-- Data for Name: channel_channelrequest_requesters; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.channel_channelrequest_requesters (id, channelrequest_id, account_id) FROM stdin;
1	1	1001
\.


--
-- Data for Name: common_queueentry; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.common_queueentry (id, queue, value, "position", claimed_until, claimed_by) FROM stdin;
\.


--
-- Data for Name: common_runtimequeuestate; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.common_runtimequeuestate (queue, next_position) FROM stdin;
\.


--
-- Data for Name: common_runtimevalue; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.common_runtimevalue (key, value, expires_at) FROM stdin;
STARTUP_SCHEDULES_INITIALIZED	1	\N
STARTTIMESTAMP	1796648300	\N
\.


--
-- Data for Name: django_admin_log; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.django_admin_log (id, action_time, object_id, object_repr, action_flag, change_message, content_type_id, user_id) FROM stdin;
\.


--
-- Data for Name: django_content_type; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.django_content_type (id, app_label, model) FROM stdin;
1	procrastinate	procrastinateevent
2	procrastinate	procrastinatejob
3	procrastinate	procrastinateperiodicdefer
4	procrastinate	procrastinateworker
5	admin	logentry
6	auth	group
7	auth	permission
8	contenttypes	contenttype
9	sessions	session
10	authtoken	token
11	authtoken	tokenproxy
12	common	queueentry
13	common	runtimequeuestate
14	common	runtimevalue
15	video	subtitlefragment
16	video	video
17	video	videowatch
18	channel	channel
19	channel	channelfollow
20	channel	channelrequest
21	playlist	playlist
22	playlist	playlistentry
23	download	download
24	task	customperiodictask
25	task	jobstate
26	task	notificationurl
27	appsettings	applicationsettings
28	user	account
29	user	federatedidentity
30	user	oidctransaction
31	user	usersettings
\.


--
-- Data for Name: django_migrations; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.django_migrations (id, app, name, applied) FROM stdin;
1	contenttypes	0001_initial	2026-12-07 13:58:24.914581+01
2	contenttypes	0002_remove_content_type_name	2026-12-07 13:58:24.916733+01
3	auth	0001_initial	2026-12-07 13:58:24.926024+01
4	auth	0002_alter_permission_name_max_length	2026-12-07 13:58:24.927747+01
5	auth	0003_alter_user_email_max_length	2026-12-07 13:58:24.929227+01
6	auth	0004_alter_user_username_opts	2026-12-07 13:58:24.930997+01
7	auth	0005_alter_user_last_login_null	2026-12-07 13:58:24.932486+01
8	auth	0006_require_contenttypes_0002	2026-12-07 13:58:24.93295+01
9	auth	0007_alter_validators_add_error_messages	2026-12-07 13:58:24.934526+01
10	auth	0008_alter_user_username_max_length	2026-12-07 13:58:24.936884+01
11	auth	0009_alter_user_last_name_max_length	2026-12-07 13:58:24.93837+01
12	auth	0010_alter_group_name_max_length	2026-12-07 13:58:24.940489+01
13	auth	0011_update_proxy_permissions	2026-12-07 13:58:24.942339+01
14	auth	0012_alter_user_first_name_max_length	2026-12-07 13:58:24.944447+01
15	user	0001_initial	2026-12-07 13:58:24.953428+01
16	admin	0001_initial	2026-12-07 13:58:24.958924+01
17	admin	0002_logentry_remove_auto_add	2026-12-07 13:58:24.961037+01
18	admin	0003_logentry_add_action_flag_choices	2026-12-07 13:58:24.963249+01
19	task	0001_initial	2026-12-07 13:58:24.965726+01
20	task	0002_notificationurl	2026-12-07 13:58:24.967497+01
21	task	0003_native_jobs_schedules	2026-12-07 13:58:24.970445+01
22	task	0004_jobstate_interruptions	2026-12-07 13:58:24.971929+01
23	procrastinate	0001_initial	2026-12-07 13:58:24.978254+01
24	procrastinate	0002_drop_started_at_column	2026-12-07 13:58:24.97932+01
25	procrastinate	0003_drop_started_at_column	2026-12-07 13:58:24.980008+01
26	procrastinate	0004_drop_procrastinate_version_table	2026-12-07 13:58:24.980837+01
27	procrastinate	0005_fix_procrastinate_fetch_job	2026-12-07 13:58:24.981794+01
28	procrastinate	0006_fix_trigger_status_events_insert	2026-12-07 13:58:24.982441+01
29	procrastinate	0007_add_queueing_lock_column	2026-12-07 13:58:24.983466+01
30	procrastinate	0008_close_fetch_job_race_condition	2026-12-07 13:58:24.984509+01
31	procrastinate	0009_add_defer_job_function	2026-12-07 13:58:24.985395+01
32	procrastinate	0010_add_procrastinate_periodic_defers	2026-12-07 13:58:24.987244+01
33	procrastinate	0011_add_foreign_key_index	2026-12-07 13:58:24.988246+01
34	procrastinate	0012_add_locks_to_periodic_defer	2026-12-07 13:58:24.989347+01
35	procrastinate	0013_fix_procrastinate_defer_periodic_job	2026-12-07 13:58:24.990245+01
36	procrastinate	0014_add_finish_job_and_retry_job_functions	2026-12-07 13:58:24.990871+01
37	procrastinate	0015_add_trigger_on_job_deletion	2026-12-07 13:58:24.991486+01
38	procrastinate	0016_delete_finished_jobs	2026-12-07 13:58:24.992066+01
39	procrastinate	0017_add_checks_to_finish_job	2026-12-07 13:58:24.992704+01
40	procrastinate	0018_add_checks_to_retry_job	2026-12-07 13:58:24.993308+01
41	procrastinate	0019_fix_finish_job_compat_issue	2026-12-07 13:58:24.993932+01
42	procrastinate	0020_add_index_on_procrastinate_jobs	2026-12-07 13:58:24.994924+01
43	procrastinate	0021_add_kwargs_to_defer_periodic_job	2026-12-07 13:58:24.996023+01
44	procrastinate	0022_null_locks_excluded	2026-12-07 13:58:24.996776+01
45	procrastinate	0023_remove_old_finish_job_function	2026-12-07 13:58:24.997641+01
46	procrastinate	0024_job_id_bigint	2026-12-07 13:58:24.999924+01
47	procrastinate	0025_add_models	2026-12-07 13:58:25.001615+01
48	procrastinate	0026_add_job_priority	2026-12-07 13:58:25.003117+01
49	procrastinate	0027_add_periodic_job_priority	2026-12-07 13:58:25.003828+01
50	procrastinate	0028_add_cancel_states	2026-12-07 13:58:25.005391+01
51	procrastinate	0029_add_additional_params_to_retry_job	2026-12-07 13:58:25.006207+01
52	procrastinate	0030_alter_procrastinateevent_options	2026-12-07 13:58:25.00684+01
53	procrastinate	0031_add_indexes_for_fetch_job	2026-12-07 13:58:25.008124+01
54	procrastinate	0032_pre_cancel_notification	2026-12-07 13:58:25.010292+01
55	procrastinate	0033_post_cancel_notification	2026-12-07 13:58:25.015059+01
56	procrastinate	0034_pre_add_heartbeat	2026-12-07 13:58:25.018223+01
57	procrastinate	0035_post_add_heartbeat	2026-12-07 13:58:25.019093+01
58	procrastinate	0036_add_worker_model	2026-12-07 13:58:25.020502+01
59	procrastinate	0037_pre_batch_defer_jobs	2026-12-07 13:58:25.021453+01
60	procrastinate	0038_post_batch_defer_jobs	2026-12-07 13:58:25.02208+01
61	procrastinate	0039_pre_priority_lock_fetch_job	2026-12-07 13:58:25.022979+01
62	procrastinate	0040_pre_retry_failed_job	2026-12-07 13:58:25.023637+01
63	procrastinate	0041_post_retry_failed_job	2026-12-07 13:58:25.024374+01
64	task	0005_worker_task_names	2026-12-07 13:58:25.025886+01
65	common	0001_runtime	2026-12-07 13:58:25.034326+01
66	common	0002_reindex_queue_names	2026-12-07 13:58:25.066778+01
67	common	0003_remove_membership_key	2026-12-07 13:58:25.071564+01
68	appsettings	0001_initial	2026-12-07 13:58:25.073594+01
69	appsettings	0002_drop_autodelete_days	2026-12-07 13:58:25.078195+01
70	appsettings	0003_drop_comment_settings	2026-12-07 13:58:25.08261+01
71	appsettings	0004_default_channel_preset	2026-12-07 13:58:25.086928+01
72	appsettings	0005_drop_playlist_size	2026-12-07 13:58:25.091337+01
73	appsettings	0006_drop_metadata_language_and_ryd_settings	2026-12-07 13:58:25.095648+01
74	appsettings	0007_retire_video_refresh_and_embedding	2026-12-07 13:58:25.10238+01
75	appsettings	0008_drop_snapshot_setting	2026-12-07 13:58:25.107465+01
76	authtoken	0001_initial	2026-12-07 13:58:25.112688+01
77	authtoken	0002_auto_20160226_1747	2026-12-07 13:58:25.121251+01
78	authtoken	0003_tokenproxy	2026-12-07 13:58:25.122692+01
79	authtoken	0004_alter_tokenproxy_options	2026-12-07 13:58:25.124273+01
80	playlist	0001_initial	2026-12-07 13:58:25.137207+01
81	playlist	0002_playlist_playlist_text_fts	2026-12-07 13:58:25.139674+01
82	playlist	0003_alter_playlist_description	2026-12-07 13:58:25.141265+01
83	channel	0001_initial	2026-12-07 13:58:25.144832+01
84	channel	0002_channel_channel_text_fts	2026-12-07 13:58:25.146334+01
85	channel	0003_alter_channel_description	2026-12-07 13:58:25.147567+01
86	channel	0004_channelfollow	2026-12-07 13:58:25.15448+01
87	channel	0005_follow_existing_channels	2026-12-07 13:58:25.160621+01
88	channel	0006_channelrequest	2026-12-07 13:58:25.170949+01
89	channel	0007_drop_autodelete_override	2026-12-07 13:58:25.177251+01
90	channel	0008_channelrequest_preset	2026-12-07 13:58:25.183325+01
91	channel	0009_drop_null_overrides	2026-12-07 13:58:25.189575+01
92	channel	0010_admins_follow_subscribed	2026-12-07 13:58:25.196404+01
93	channel	0011_admins_follow_playlist_owners	2026-12-07 13:58:25.203677+01
94	channel	0012_subscription_schedule	2026-12-07 13:58:25.207482+01
95	channel	0013_check_policy	2026-12-07 13:58:25.210451+01
96	channel	0014_stagger_fallback	2026-12-07 13:58:25.220962+01
97	download	0001_initial	2026-12-07 13:58:25.225468+01
98	sessions	0001_initial	2026-12-07 13:58:25.227904+01
99	user	0002_usersettings	2026-12-07 13:58:25.233459+01
100	user	0003_oidctransaction_federatedidentity	2026-12-07 13:58:25.240847+01
101	user	0004_page_size_default	2026-12-07 13:58:25.248244+01
102	video	0001_initial	2026-12-07 13:58:25.275549+01
103	video	0002_subtitlefragment_subtitle_text_fts_and_more	2026-12-07 13:58:25.280513+01
104	video	0003_alter_video_description	2026-12-07 13:58:25.283217+01
105	video	0004_videowatch	2026-12-07 13:58:25.291707+01
106	video	0005_copy_watched_to_accounts	2026-12-07 13:58:25.299623+01
107	video	0006_remove_video_watched	2026-12-07 13:58:25.304515+01
108	video	0007_delete_videocomments	2026-12-07 13:58:25.30567+01
109	video	0008_availability_checked_at	2026-12-07 13:58:25.311768+01
110	video	0009_remove_dislike_count_and_rating	2026-12-07 13:58:25.314888+01
111	video	0010_remove_stored_sponsorblock	2026-12-07 13:58:25.315727+01
112	video	0011_clean_upstream_statistics	2026-12-07 13:58:25.317325+01
113	video	0012_remove_upstream_statistics_columns	2026-12-07 13:58:25.321756+01
114	video	0013_video_podcast	2026-12-07 13:58:25.325141+01
\.


--
-- Data for Name: django_session; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.django_session (session_key, session_data, expire_date) FROM stdin;
\.


--
-- Data for Name: download_download; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.download_download (id, channel_id, title, status, video_type, "timestamp", metadata) FROM stdin;
contractQ01	UCcontractAAAAAAAAAAAAAA	Queued alpha video	pending	videos	1767225600	{"duration": "10:00", "published": "2025-05-01", "auto_start": false, "channel_name": "Contract Channel A", "vid_thumb_url": "https://example.com/q1.jpg", "channel_indexed": true}
contractQ02	UCcontractBBBBBBBBBBBBBB	Queued beta short	pending	shorts	1767225601	{"duration": "0:30", "published": "2025-05-02", "auto_start": false, "channel_name": "Contract Channel B", "vid_thumb_url": "https://example.com/q2.jpg", "channel_indexed": true}
contractQ03	UCcontractAAAAAAAAAAAAAA	Ignored alpha video	ignore	videos	1767225602	{"duration": "5:00", "published": "2025-05-03", "auto_start": false, "channel_name": "Contract Channel A", "ignore_reason": "rolling_window", "vid_thumb_url": "https://example.com/q3.jpg", "channel_indexed": true}
\.


--
-- Data for Name: playlist_playlist; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.playlist_playlist (id, name, description, channel_id, channel_name, active, subscribed, sort_order, playlist_type, last_refresh, metadata) FROM stdin;
PLcontract000000000000000000000001	Contract playlist	Regular playlist of channel A.	UCcontractAAAAAAAAAAAAAA	Contract Channel A	t	t	top	regular	1767225600	{"playlist_thumbnail": "https://example.com/pl.jpg"}
playlist_00000000-0000-4000-8000-00000000c0de	Contract custom list	\N			t	f	top	custom	1767225600	{}
\.


--
-- Data for Name: playlist_playlistentry; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.playlist_playlistentry (id, video_id, "position", title, uploader, playlist_id) FROM stdin;
1	contractV01	0	Alpha first video	Contract Channel A	PLcontract000000000000000000000001
2	contractX99	1	Missing entry	Contract Channel A	PLcontract000000000000000000000001
3	contractV02	2	Alpha second video	Contract Channel A	PLcontract000000000000000000000001
4	contractV04	0	Beta only video	Contract Channel B	playlist_00000000-0000-4000-8000-00000000c0de
\.


--
-- Data for Name: procrastinate_events; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.procrastinate_events (id, job_id, type, at) FROM stdin;
\.


--
-- Data for Name: procrastinate_jobs; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.procrastinate_jobs (id, queue_name, task_name, lock, args, status, scheduled_at, attempts, queueing_lock, priority, abort_requested, worker_id) FROM stdin;
\.


--
-- Data for Name: procrastinate_periodic_defers; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.procrastinate_periodic_defers (id, task_name, defer_timestamp, job_id, periodic_id) FROM stdin;
\.


--
-- Data for Name: procrastinate_workers; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.procrastinate_workers (id, last_heartbeat) FROM stdin;
\.


--
-- Data for Name: task_customperiodictask; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.task_customperiodictask (id, name, schedule, task_config, last_run_at) FROM stdin;
1	check_reindex	0 12 *	{"days": 90}	2099-01-01 01:00:00+01
2	check_video_availability	0 13 *	{}	2099-01-01 01:00:00+01
3	thumbnail_check	0 17 *	{}	2099-01-01 01:00:00+01
\.


--
-- Data for Name: task_jobstate; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.task_jobstate (id, task_id, name, status, result, traceback, date_done, command, progress, interruptions) FROM stdin;
\.


--
-- Data for Name: task_notificationurl; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.task_notificationurl (id, task_name, url) FROM stdin;
\.


--
-- Data for Name: user_account; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.user_account (id, password, last_login, is_superuser, name, is_staff) FROM stdin;
1	pbkdf2_sha256$1200000$dsudoZGY8UJONOsJaHbDuG$7YwJ0iS6A3mYKNlThqPf87bZ19ineGU5cxeuSA4G250=	\N	t	ci	t
1001	pbkdf2_sha256$1200000$contractviewersalt$PNFlFK7I5meETyVEB89xkRhqz1zhWG4VR2evnZOZGM4=	\N	f	viewer	f
\.


--
-- Data for Name: user_account_groups; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.user_account_groups (id, account_id, group_id) FROM stdin;
\.


--
-- Data for Name: user_account_user_permissions; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.user_account_user_permissions (id, account_id, permission_id) FROM stdin;
\.


--
-- Data for Name: user_federatedidentity; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.user_federatedidentity (id, issuer, subject, account_id) FROM stdin;
\.


--
-- Data for Name: user_oidctransaction; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.user_oidctransaction (state_hash, session_key, created_at) FROM stdin;
\.


--
-- Data for Name: user_usersettings; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.user_usersettings (account_id, "values") FROM stdin;
\.


--
-- Data for Name: video_subtitlefragment; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.video_subtitlefragment (id, language, source, "position", start, "end", text, metadata, video_id) FROM stdin;
1	en	user	0	0	2.5	welcome to the contract garden	{}	contractV01
2	en	user	1	2.5	5	tomatoes need sun	{}	contractV01
\.


--
-- Data for Name: video_video; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.video_video (id, title, description, published, downloaded_at, last_refresh, video_type, active, duration, media_url, media_size, tags, metadata, channel_id, availability_checked_at, podcast) FROM stdin;
contractV01	Alpha first video	A searchable description about gardening.	2025-01-01 13:00:00+01	2026-01-02 13:00:00+01	1767225600	videos	t	120	UCcontractAAAAAAAAAAAAAA/contractV01.mp4	4096	["garden", "alpha"]	{"player": {}, "streams": [{"type": "video", "codec": "h264", "index": 0, "width": 1280, "height": 720, "bitrate": 1000000}, {"type": "audio", "codec": "aac", "index": 1, "bitrate": 128000}], "category": ["Education"], "subtitles": [{"ext": "vtt", "url": "https://example.com/sub.vtt", "lang": "en", "name": "English", "source": "user", "media_url": "UCcontractAAAAAAAAAAAAAA/contractV01.en.vtt"}], "vid_thumb_url": "https://i.ytimg.com/vi/x/maxresdefault.jpg"}	UCcontractAAAAAAAAAAAAAA	\N	f
contractV02	Alpha second video	Another description.	2025-02-01 13:00:00+01	2026-01-03 13:00:00+01	1767225600	videos	t	300	UCcontractAAAAAAAAAAAAAA/contractV02.mp4	4096	["alpha"]	{"player": {}, "streams": [{"type": "video", "codec": "h264", "index": 0, "width": 1280, "height": 720, "bitrate": 1000000}, {"type": "audio", "codec": "aac", "index": 1, "bitrate": 128000}], "category": ["Education"], "subtitles": [{"ext": "vtt", "url": "https://example.com/sub.vtt", "lang": "en", "name": "English", "source": "user", "media_url": "UCcontractAAAAAAAAAAAAAA/contractV02.en.vtt"}], "vid_thumb_url": "https://i.ytimg.com/vi/x/maxresdefault.jpg"}	UCcontractAAAAAAAAAAAAAA	\N	f
contractS01	Alpha short		2025-03-01 13:00:00+01	2026-01-04 13:00:00+01	1767225600	shorts	t	30	UCcontractAAAAAAAAAAAAAA/contractS01.mp4	4096	[]	{"player": {}, "streams": [{"type": "video", "codec": "h264", "index": 0, "width": 1280, "height": 720, "bitrate": 1000000}, {"type": "audio", "codec": "aac", "index": 1, "bitrate": 128000}], "category": ["Entertainment"], "subtitles": [{"ext": "vtt", "url": "https://example.com/sub.vtt", "lang": "en", "name": "English", "source": "user", "media_url": "UCcontractAAAAAAAAAAAAAA/contractS01.en.vtt"}], "vid_thumb_url": "https://i.ytimg.com/vi/x/maxresdefault.jpg"}	UCcontractAAAAAAAAAAAAAA	\N	f
contractV04	Beta only video	Beta channel video.	2025-04-01 14:00:00+02	2026-01-05 13:00:00+01	1767225600	videos	t	600	UCcontractBBBBBBBBBBBBBB/contractV04.mp4	4096	["beta"]	{"player": {}, "streams": [{"type": "video", "codec": "h264", "index": 0, "width": 1280, "height": 720, "bitrate": 1000000}, {"type": "audio", "codec": "aac", "index": 1, "bitrate": 128000}], "category": ["Music"], "subtitles": [{"ext": "vtt", "url": "https://example.com/sub.vtt", "lang": "en", "name": "English", "source": "user", "media_url": "UCcontractBBBBBBBBBBBBBB/contractV04.en.vtt"}], "vid_thumb_url": "https://i.ytimg.com/vi/x/maxresdefault.jpg"}	UCcontractBBBBBBBBBBBBBB	\N	f
\.


--
-- Data for Name: video_videowatch; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.video_videowatch (id, watched_at, account_id, video_id) FROM stdin;
1	1767312000	1001	contractV01
\.


--
-- Name: auth_group_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.auth_group_id_seq', 1, false);


--
-- Name: auth_group_permissions_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.auth_group_permissions_id_seq', 1, false);


--
-- Name: auth_permission_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.auth_permission_id_seq', 124, true);


--
-- Name: channel_channelfollow_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.channel_channelfollow_id_seq', 100, true);


--
-- Name: channel_channelrequest_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.channel_channelrequest_id_seq', 100, true);


--
-- Name: channel_channelrequest_requesters_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.channel_channelrequest_requesters_id_seq', 100, true);


--
-- Name: common_queueentry_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.common_queueentry_id_seq', 1, false);


--
-- Name: django_admin_log_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.django_admin_log_id_seq', 1, false);


--
-- Name: django_content_type_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.django_content_type_id_seq', 31, true);


--
-- Name: django_migrations_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.django_migrations_id_seq', 114, true);


--
-- Name: playlist_playlistentry_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.playlist_playlistentry_id_seq', 100, true);


--
-- Name: procrastinate_events_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.procrastinate_events_id_seq', 1, false);


--
-- Name: procrastinate_jobs_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.procrastinate_jobs_id_seq', 1, false);


--
-- Name: procrastinate_periodic_defers_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.procrastinate_periodic_defers_id_seq', 1, false);


--
-- Name: procrastinate_workers_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.procrastinate_workers_id_seq', 1, false);


--
-- Name: task_customperiodictask_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.task_customperiodictask_id_seq', 3, true);


--
-- Name: task_jobstate_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.task_jobstate_id_seq', 1, false);


--
-- Name: task_notificationurl_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.task_notificationurl_id_seq', 1, false);


--
-- Name: user_account_groups_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.user_account_groups_id_seq', 1, false);


--
-- Name: user_account_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.user_account_id_seq', 1001, true);


--
-- Name: user_account_user_permissions_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.user_account_user_permissions_id_seq', 1, false);


--
-- Name: user_federatedidentity_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.user_federatedidentity_id_seq', 1, false);


--
-- Name: video_subtitlefragment_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.video_subtitlefragment_id_seq', 100, true);


--
-- Name: video_videowatch_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.video_videowatch_id_seq', 100, true);


--
-- Name: appsettings_applicationsettings appsettings_applicationsettings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.appsettings_applicationsettings
    ADD CONSTRAINT appsettings_applicationsettings_pkey PRIMARY KEY (id);


--
-- Name: auth_group auth_group_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group
    ADD CONSTRAINT auth_group_name_key UNIQUE (name);


--
-- Name: auth_group_permissions auth_group_permissions_group_id_permission_id_0cd325b0_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissions_group_id_permission_id_0cd325b0_uniq UNIQUE (group_id, permission_id);


--
-- Name: auth_group_permissions auth_group_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissions_pkey PRIMARY KEY (id);


--
-- Name: auth_group auth_group_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group
    ADD CONSTRAINT auth_group_pkey PRIMARY KEY (id);


--
-- Name: auth_permission auth_permission_content_type_id_codename_01ab375a_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_permission
    ADD CONSTRAINT auth_permission_content_type_id_codename_01ab375a_uniq UNIQUE (content_type_id, codename);


--
-- Name: auth_permission auth_permission_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_permission
    ADD CONSTRAINT auth_permission_pkey PRIMARY KEY (id);


--
-- Name: authtoken_token authtoken_token_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.authtoken_token
    ADD CONSTRAINT authtoken_token_pkey PRIMARY KEY (key);


--
-- Name: authtoken_token authtoken_token_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.authtoken_token
    ADD CONSTRAINT authtoken_token_user_id_key UNIQUE (user_id);


--
-- Name: channel_channel channel_channel_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channel
    ADD CONSTRAINT channel_channel_pkey PRIMARY KEY (id);


--
-- Name: channel_channelfollow channel_channelfollow_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelfollow
    ADD CONSTRAINT channel_channelfollow_pkey PRIMARY KEY (id);


--
-- Name: channel_channelrequest channel_channelrequest_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest
    ADD CONSTRAINT channel_channelrequest_pkey PRIMARY KEY (id);


--
-- Name: channel_channelrequest_requesters channel_channelrequest_r_channelrequest_id_accoun_43e012c3_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest_requesters
    ADD CONSTRAINT channel_channelrequest_r_channelrequest_id_accoun_43e012c3_uniq UNIQUE (channelrequest_id, account_id);


--
-- Name: channel_channelrequest_requesters channel_channelrequest_requesters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest_requesters
    ADD CONSTRAINT channel_channelrequest_requesters_pkey PRIMARY KEY (id);


--
-- Name: channel_channelfollow channel_follow_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelfollow
    ADD CONSTRAINT channel_follow_key UNIQUE (account_id, channel_id);


--
-- Name: common_queueentry common_queueentry_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.common_queueentry
    ADD CONSTRAINT common_queueentry_pkey PRIMARY KEY (id);


--
-- Name: common_runtimequeuestate common_runtimequeuestate_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.common_runtimequeuestate
    ADD CONSTRAINT common_runtimequeuestate_pkey PRIMARY KEY (queue);


--
-- Name: common_runtimevalue common_runtimevalue_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.common_runtimevalue
    ADD CONSTRAINT common_runtimevalue_pkey PRIMARY KEY (key);


--
-- Name: django_admin_log django_admin_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_admin_log
    ADD CONSTRAINT django_admin_log_pkey PRIMARY KEY (id);


--
-- Name: django_content_type django_content_type_app_label_model_76bd3d3b_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_content_type
    ADD CONSTRAINT django_content_type_app_label_model_76bd3d3b_uniq UNIQUE (app_label, model);


--
-- Name: django_content_type django_content_type_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_content_type
    ADD CONSTRAINT django_content_type_pkey PRIMARY KEY (id);


--
-- Name: django_migrations django_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_migrations
    ADD CONSTRAINT django_migrations_pkey PRIMARY KEY (id);


--
-- Name: django_session django_session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_session
    ADD CONSTRAINT django_session_pkey PRIMARY KEY (session_key);


--
-- Name: download_download download_download_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.download_download
    ADD CONSTRAINT download_download_pkey PRIMARY KEY (id);


--
-- Name: user_federatedidentity federated_identity_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_federatedidentity
    ADD CONSTRAINT federated_identity_key UNIQUE (issuer, subject);


--
-- Name: playlist_playlistentry playlist_entry_position; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playlist_playlistentry
    ADD CONSTRAINT playlist_entry_position UNIQUE (playlist_id, "position");


--
-- Name: playlist_playlist playlist_playlist_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playlist_playlist
    ADD CONSTRAINT playlist_playlist_pkey PRIMARY KEY (id);


--
-- Name: playlist_playlistentry playlist_playlistentry_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playlist_playlistentry
    ADD CONSTRAINT playlist_playlistentry_pkey PRIMARY KEY (id);


--
-- Name: procrastinate_events procrastinate_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_events
    ADD CONSTRAINT procrastinate_events_pkey PRIMARY KEY (id);


--
-- Name: procrastinate_jobs procrastinate_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_jobs
    ADD CONSTRAINT procrastinate_jobs_pkey PRIMARY KEY (id);


--
-- Name: procrastinate_periodic_defers procrastinate_periodic_defers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_periodic_defers
    ADD CONSTRAINT procrastinate_periodic_defers_pkey PRIMARY KEY (id);


--
-- Name: procrastinate_periodic_defers procrastinate_periodic_defers_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_periodic_defers
    ADD CONSTRAINT procrastinate_periodic_defers_unique UNIQUE (task_name, periodic_id, defer_timestamp);


--
-- Name: procrastinate_workers procrastinate_workers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_workers
    ADD CONSTRAINT procrastinate_workers_pkey PRIMARY KEY (id);


--
-- Name: common_queueentry runtime_queue_value_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.common_queueentry
    ADD CONSTRAINT runtime_queue_value_unique UNIQUE (queue, value);


--
-- Name: video_subtitlefragment subtitle_fragment_identity; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_subtitlefragment
    ADD CONSTRAINT subtitle_fragment_identity UNIQUE (video_id, language, source, "position");


--
-- Name: task_customperiodictask task_customperiodictask_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_customperiodictask
    ADD CONSTRAINT task_customperiodictask_name_key UNIQUE (name);


--
-- Name: task_customperiodictask task_customperiodictask_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_customperiodictask
    ADD CONSTRAINT task_customperiodictask_pkey PRIMARY KEY (id);


--
-- Name: task_jobstate task_jobstate_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_jobstate
    ADD CONSTRAINT task_jobstate_pkey PRIMARY KEY (id);


--
-- Name: task_jobstate task_jobstate_task_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_jobstate
    ADD CONSTRAINT task_jobstate_task_id_key UNIQUE (task_id);


--
-- Name: task_notificationurl task_notification_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_notificationurl
    ADD CONSTRAINT task_notification_unique UNIQUE (task_name, url);


--
-- Name: task_notificationurl task_notificationurl_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_notificationurl
    ADD CONSTRAINT task_notificationurl_pkey PRIMARY KEY (id);


--
-- Name: user_account_groups user_account_groups_account_id_group_id_0afab7e7_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_groups
    ADD CONSTRAINT user_account_groups_account_id_group_id_0afab7e7_uniq UNIQUE (account_id, group_id);


--
-- Name: user_account_groups user_account_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_groups
    ADD CONSTRAINT user_account_groups_pkey PRIMARY KEY (id);


--
-- Name: user_account user_account_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account
    ADD CONSTRAINT user_account_name_key UNIQUE (name);


--
-- Name: user_account user_account_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account
    ADD CONSTRAINT user_account_pkey PRIMARY KEY (id);


--
-- Name: user_account_user_permissions user_account_user_permis_account_id_permission_id_c5aa224c_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_user_permissions
    ADD CONSTRAINT user_account_user_permis_account_id_permission_id_c5aa224c_uniq UNIQUE (account_id, permission_id);


--
-- Name: user_account_user_permissions user_account_user_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_user_permissions
    ADD CONSTRAINT user_account_user_permissions_pkey PRIMARY KEY (id);


--
-- Name: user_federatedidentity user_federatedidentity_account_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_federatedidentity
    ADD CONSTRAINT user_federatedidentity_account_id_key UNIQUE (account_id);


--
-- Name: user_federatedidentity user_federatedidentity_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_federatedidentity
    ADD CONSTRAINT user_federatedidentity_pkey PRIMARY KEY (id);


--
-- Name: user_oidctransaction user_oidctransaction_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_oidctransaction
    ADD CONSTRAINT user_oidctransaction_pkey PRIMARY KEY (state_hash);


--
-- Name: user_usersettings user_usersettings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_usersettings
    ADD CONSTRAINT user_usersettings_pkey PRIMARY KEY (account_id);


--
-- Name: video_subtitlefragment video_subtitlefragment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_subtitlefragment
    ADD CONSTRAINT video_subtitlefragment_pkey PRIMARY KEY (id);


--
-- Name: video_video video_video_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_video
    ADD CONSTRAINT video_video_pkey PRIMARY KEY (id);


--
-- Name: video_videowatch video_videowatch_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_videowatch
    ADD CONSTRAINT video_videowatch_pkey PRIMARY KEY (id);


--
-- Name: video_videowatch video_watch_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_videowatch
    ADD CONSTRAINT video_watch_key UNIQUE (account_id, video_id);


--
-- Name: auth_group_name_a6ea08ec_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_group_name_a6ea08ec_like ON public.auth_group USING btree (name varchar_pattern_ops);


--
-- Name: auth_group_permissions_group_id_b120cbf9; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_group_permissions_group_id_b120cbf9 ON public.auth_group_permissions USING btree (group_id);


--
-- Name: auth_group_permissions_permission_id_84c5c92e; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_group_permissions_permission_id_84c5c92e ON public.auth_group_permissions USING btree (permission_id);


--
-- Name: auth_permission_content_type_id_2f476e4b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_permission_content_type_id_2f476e4b ON public.auth_permission USING btree (content_type_id);


--
-- Name: authtoken_token_key_10f0b77e_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX authtoken_token_key_10f0b77e_like ON public.authtoken_token USING btree (key varchar_pattern_ops);


--
-- Name: channel_channel_active_c2bd1e2d; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channel_active_c2bd1e2d ON public.channel_channel USING btree (active);


--
-- Name: channel_channel_id_2af316fa_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channel_id_2af316fa_like ON public.channel_channel USING btree (id varchar_pattern_ops);


--
-- Name: channel_channel_next_subscription_check_60635f7d; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channel_next_subscription_check_60635f7d ON public.channel_channel USING btree (next_subscription_check);


--
-- Name: channel_channel_subscribed_4418d319; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channel_subscribed_4418d319 ON public.channel_channel USING btree (subscribed);


--
-- Name: channel_channelfollow_account_id_ac9b576a; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelfollow_account_id_ac9b576a ON public.channel_channelfollow USING btree (account_id);


--
-- Name: channel_channelfollow_channel_id_691ecbfd; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelfollow_channel_id_691ecbfd ON public.channel_channelfollow USING btree (channel_id);


--
-- Name: channel_channelfollow_channel_id_691ecbfd_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelfollow_channel_id_691ecbfd_like ON public.channel_channelfollow USING btree (channel_id varchar_pattern_ops);


--
-- Name: channel_channelrequest_channel_id_7c163604; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_channel_id_7c163604 ON public.channel_channelrequest USING btree (channel_id);


--
-- Name: channel_channelrequest_channel_id_7c163604_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_channel_id_7c163604_like ON public.channel_channelrequest USING btree (channel_id varchar_pattern_ops);


--
-- Name: channel_channelrequest_decided_by_id_cf060f39; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_decided_by_id_cf060f39 ON public.channel_channelrequest USING btree (decided_by_id);


--
-- Name: channel_channelrequest_requested_by_id_c2d1925b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_requested_by_id_c2d1925b ON public.channel_channelrequest USING btree (requested_by_id);


--
-- Name: channel_channelrequest_requesters_account_id_aebbdec3; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_requesters_account_id_aebbdec3 ON public.channel_channelrequest_requesters USING btree (account_id);


--
-- Name: channel_channelrequest_requesters_channelrequest_id_9120410a; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_requesters_channelrequest_id_9120410a ON public.channel_channelrequest_requesters USING btree (channelrequest_id);


--
-- Name: channel_channelrequest_status_290e8743; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_status_290e8743 ON public.channel_channelrequest USING btree (status);


--
-- Name: channel_channelrequest_status_290e8743_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_channelrequest_status_290e8743_like ON public.channel_channelrequest USING btree (status varchar_pattern_ops);


--
-- Name: channel_request_one_pending; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX channel_request_one_pending ON public.channel_channelrequest USING btree (channel_id) WHERE ((channel_id IS NOT NULL) AND ((status)::text = 'pending'::text));


--
-- Name: channel_text_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX channel_text_fts ON public.channel_channel USING gin (to_tsvector('english'::regconfig, ((COALESCE(name, ''::text) || ' '::text) || COALESCE(description, ''::text))));


--
-- Name: common_queueentry_claimed_until_ad50c3ba; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX common_queueentry_claimed_until_ad50c3ba ON public.common_queueentry USING btree (claimed_until);


--
-- Name: common_runtimequeuestate_queue_a6c3b55d_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX common_runtimequeuestate_queue_a6c3b55d_like ON public.common_runtimequeuestate USING btree (queue text_pattern_ops);


--
-- Name: common_runtimevalue_expires_at_8239f0c9; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX common_runtimevalue_expires_at_8239f0c9 ON public.common_runtimevalue USING btree (expires_at);


--
-- Name: common_runtimevalue_key_f96834c4_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX common_runtimevalue_key_f96834c4_like ON public.common_runtimevalue USING btree (key text_pattern_ops);


--
-- Name: django_admin_log_content_type_id_c4bce8eb; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_admin_log_content_type_id_c4bce8eb ON public.django_admin_log USING btree (content_type_id);


--
-- Name: django_admin_log_user_id_c564eba6; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_admin_log_user_id_c564eba6 ON public.django_admin_log USING btree (user_id);


--
-- Name: django_session_expire_date_a5c62663; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_session_expire_date_a5c62663 ON public.django_session USING btree (expire_date);


--
-- Name: django_session_session_key_c0390e0f_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_session_session_key_c0390e0f_like ON public.django_session USING btree (session_key varchar_pattern_ops);


--
-- Name: download_download_channel_id_641ba542; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_channel_id_641ba542 ON public.download_download USING btree (channel_id);


--
-- Name: download_download_channel_id_641ba542_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_channel_id_641ba542_like ON public.download_download USING btree (channel_id varchar_pattern_ops);


--
-- Name: download_download_id_8ae7d22b_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_id_8ae7d22b_like ON public.download_download USING btree (id varchar_pattern_ops);


--
-- Name: download_download_status_f6b6ad5b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_status_f6b6ad5b ON public.download_download USING btree (status);


--
-- Name: download_download_status_f6b6ad5b_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_status_f6b6ad5b_like ON public.download_download USING btree (status varchar_pattern_ops);


--
-- Name: download_download_timestamp_470bd6de; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_timestamp_470bd6de ON public.download_download USING btree ("timestamp");


--
-- Name: download_download_video_type_34329014; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_video_type_34329014 ON public.download_download USING btree (video_type);


--
-- Name: download_download_video_type_34329014_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX download_download_video_type_34329014_like ON public.download_download USING btree (video_type varchar_pattern_ops);


--
-- Name: idx_procrastinate_jobs_worker_not_null; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_procrastinate_jobs_worker_not_null ON public.procrastinate_jobs USING btree (worker_id) WHERE ((worker_id IS NOT NULL) AND (status = 'doing'::public.procrastinate_job_status));


--
-- Name: idx_procrastinate_workers_last_heartbeat; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_procrastinate_workers_last_heartbeat ON public.procrastinate_workers USING btree (last_heartbeat);


--
-- Name: playlist_playlist_active_b17044b6; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlist_active_b17044b6 ON public.playlist_playlist USING btree (active);


--
-- Name: playlist_playlist_channel_id_be23b1c0; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlist_channel_id_be23b1c0 ON public.playlist_playlist USING btree (channel_id);


--
-- Name: playlist_playlist_channel_id_be23b1c0_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlist_channel_id_be23b1c0_like ON public.playlist_playlist USING btree (channel_id varchar_pattern_ops);


--
-- Name: playlist_playlist_id_025738ab_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlist_id_025738ab_like ON public.playlist_playlist USING btree (id varchar_pattern_ops);


--
-- Name: playlist_playlist_subscribed_90e11d4c; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlist_subscribed_90e11d4c ON public.playlist_playlist USING btree (subscribed);


--
-- Name: playlist_playlistentry_playlist_id_0491ade2; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlistentry_playlist_id_0491ade2 ON public.playlist_playlistentry USING btree (playlist_id);


--
-- Name: playlist_playlistentry_playlist_id_0491ade2_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlistentry_playlist_id_0491ade2_like ON public.playlist_playlistentry USING btree (playlist_id varchar_pattern_ops);


--
-- Name: playlist_playlistentry_video_id_37e3ecb4; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlistentry_video_id_37e3ecb4 ON public.playlist_playlistentry USING btree (video_id);


--
-- Name: playlist_playlistentry_video_id_37e3ecb4_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_playlistentry_video_id_37e3ecb4_like ON public.playlist_playlistentry USING btree (video_id varchar_pattern_ops);


--
-- Name: playlist_text_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX playlist_text_fts ON public.playlist_playlist USING gin (to_tsvector('english'::regconfig, ((COALESCE(name, ''::text) || ' '::text) || COALESCE(description, ''::text))));


--
-- Name: procrastinate_events_job_id_fkey_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX procrastinate_events_job_id_fkey_v1 ON public.procrastinate_events USING btree (job_id);


--
-- Name: procrastinate_jobs_id_lock_idx_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX procrastinate_jobs_id_lock_idx_v1 ON public.procrastinate_jobs USING btree (id, lock) WHERE (status = ANY (ARRAY['todo'::public.procrastinate_job_status, 'doing'::public.procrastinate_job_status]));


--
-- Name: procrastinate_jobs_lock_idx_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX procrastinate_jobs_lock_idx_v1 ON public.procrastinate_jobs USING btree (lock) WHERE (status = 'doing'::public.procrastinate_job_status);


--
-- Name: procrastinate_jobs_priority_idx_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX procrastinate_jobs_priority_idx_v1 ON public.procrastinate_jobs USING btree (priority DESC, id) WHERE (status = 'todo'::public.procrastinate_job_status);


--
-- Name: procrastinate_jobs_queue_name_idx_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX procrastinate_jobs_queue_name_idx_v1 ON public.procrastinate_jobs USING btree (queue_name);


--
-- Name: procrastinate_jobs_queueing_lock_idx_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX procrastinate_jobs_queueing_lock_idx_v1 ON public.procrastinate_jobs USING btree (queueing_lock) WHERE (status = 'todo'::public.procrastinate_job_status);


--
-- Name: procrastinate_periodic_defers_job_id_fkey_v1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX procrastinate_periodic_defers_job_id_fkey_v1 ON public.procrastinate_periodic_defers USING btree (job_id);


--
-- Name: runtime_queue_position; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX runtime_queue_position ON public.common_queueentry USING btree (queue, "position");


--
-- Name: subtitle_text_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX subtitle_text_fts ON public.video_subtitlefragment USING gin (to_tsvector('english'::regconfig, COALESCE(text, ''::text)));


--
-- Name: task_customperiodictask_name_6cb1784e_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX task_customperiodictask_name_6cb1784e_like ON public.task_customperiodictask USING btree (name varchar_pattern_ops);


--
-- Name: task_jobstate_task_id_6eae83ba_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX task_jobstate_task_id_6eae83ba_like ON public.task_jobstate USING btree (task_id varchar_pattern_ops);


--
-- Name: user_account_groups_account_id_d594c05c; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_account_groups_account_id_d594c05c ON public.user_account_groups USING btree (account_id);


--
-- Name: user_account_groups_group_id_6b82accd; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_account_groups_group_id_6b82accd ON public.user_account_groups USING btree (group_id);


--
-- Name: user_account_name_5c6af29b_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_account_name_5c6af29b_like ON public.user_account USING btree (name varchar_pattern_ops);


--
-- Name: user_account_user_permissions_account_id_5d3b4744; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_account_user_permissions_account_id_5d3b4744 ON public.user_account_user_permissions USING btree (account_id);


--
-- Name: user_account_user_permissions_permission_id_6799c095; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_account_user_permissions_permission_id_6799c095 ON public.user_account_user_permissions USING btree (permission_id);


--
-- Name: user_oidctransaction_state_hash_532d6e79_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_oidctransaction_state_hash_532d6e79_like ON public.user_oidctransaction USING btree (state_hash varchar_pattern_ops);


--
-- Name: video_subtitlefragment_video_id_5f452eb6; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_subtitlefragment_video_id_5f452eb6 ON public.video_subtitlefragment USING btree (video_id);


--
-- Name: video_subtitlefragment_video_id_5f452eb6_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_subtitlefragment_video_id_5f452eb6_like ON public.video_subtitlefragment USING btree (video_id varchar_pattern_ops);


--
-- Name: video_text_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_text_fts ON public.video_video USING gin (to_tsvector('english'::regconfig, ((COALESCE(title, ''::text) || ' '::text) || COALESCE(description, ''::text))));


--
-- Name: video_title_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_title_trgm ON public.video_video USING gin (title public.gin_trgm_ops);


--
-- Name: video_video_active_cbdcd747; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_active_cbdcd747 ON public.video_video USING btree (active);


--
-- Name: video_video_channel_id_f53a78f8; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_channel_id_f53a78f8 ON public.video_video USING btree (channel_id);


--
-- Name: video_video_channel_id_f53a78f8_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_channel_id_f53a78f8_like ON public.video_video USING btree (channel_id varchar_pattern_ops);


--
-- Name: video_video_downloaded_at_fe114a4a; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_downloaded_at_fe114a4a ON public.video_video USING btree (downloaded_at);


--
-- Name: video_video_id_bee8951f_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_id_bee8951f_like ON public.video_video USING btree (id varchar_pattern_ops);


--
-- Name: video_video_podcast_5d130d8f; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_podcast_5d130d8f ON public.video_video USING btree (podcast);


--
-- Name: video_video_published_e1df5d5c; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_published_e1df5d5c ON public.video_video USING btree (published);


--
-- Name: video_video_video_type_3dfde573; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_video_type_3dfde573 ON public.video_video USING btree (video_type);


--
-- Name: video_video_video_type_3dfde573_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_video_video_type_3dfde573_like ON public.video_video USING btree (video_type varchar_pattern_ops);


--
-- Name: video_videowatch_account_id_5e2e91aa; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_videowatch_account_id_5e2e91aa ON public.video_videowatch USING btree (account_id);


--
-- Name: video_videowatch_video_id_a7706565; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_videowatch_video_id_a7706565 ON public.video_videowatch USING btree (video_id);


--
-- Name: video_videowatch_video_id_a7706565_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX video_videowatch_video_id_a7706565_like ON public.video_videowatch USING btree (video_id varchar_pattern_ops);


--
-- Name: procrastinate_jobs procrastinate_jobs_notify_queue_job_aborted_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_jobs_notify_queue_job_aborted_v1 AFTER UPDATE OF abort_requested ON public.procrastinate_jobs FOR EACH ROW WHEN (((old.abort_requested = false) AND (new.abort_requested = true) AND (new.status = 'doing'::public.procrastinate_job_status))) EXECUTE FUNCTION public.procrastinate_notify_queue_abort_job_v1();


--
-- Name: procrastinate_jobs procrastinate_jobs_notify_queue_job_inserted_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_jobs_notify_queue_job_inserted_v1 AFTER INSERT ON public.procrastinate_jobs FOR EACH ROW WHEN ((new.status = 'todo'::public.procrastinate_job_status)) EXECUTE FUNCTION public.procrastinate_notify_queue_job_inserted_v1();


--
-- Name: procrastinate_jobs procrastinate_trigger_abort_requested_events_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_trigger_abort_requested_events_v1 AFTER UPDATE OF abort_requested ON public.procrastinate_jobs FOR EACH ROW WHEN ((new.abort_requested = true)) EXECUTE FUNCTION public.procrastinate_trigger_abort_requested_events_procedure_v1();


--
-- Name: procrastinate_jobs procrastinate_trigger_delete_jobs_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_trigger_delete_jobs_v1 BEFORE DELETE ON public.procrastinate_jobs FOR EACH ROW EXECUTE FUNCTION public.procrastinate_unlink_periodic_defers_v1();


--
-- Name: procrastinate_jobs procrastinate_trigger_scheduled_events_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_trigger_scheduled_events_v1 AFTER INSERT OR UPDATE ON public.procrastinate_jobs FOR EACH ROW WHEN (((new.scheduled_at IS NOT NULL) AND (new.status = 'todo'::public.procrastinate_job_status))) EXECUTE FUNCTION public.procrastinate_trigger_function_scheduled_events_v1();


--
-- Name: procrastinate_jobs procrastinate_trigger_status_events_insert_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_trigger_status_events_insert_v1 AFTER INSERT ON public.procrastinate_jobs FOR EACH ROW WHEN ((new.status = 'todo'::public.procrastinate_job_status)) EXECUTE FUNCTION public.procrastinate_trigger_function_status_events_insert_v1();


--
-- Name: procrastinate_jobs procrastinate_trigger_status_events_update_v1; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER procrastinate_trigger_status_events_update_v1 AFTER UPDATE OF status ON public.procrastinate_jobs FOR EACH ROW EXECUTE FUNCTION public.procrastinate_trigger_function_status_events_update_v1();


--
-- Name: auth_group_permissions auth_group_permissio_permission_id_84c5c92e_fk_auth_perm; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissio_permission_id_84c5c92e_fk_auth_perm FOREIGN KEY (permission_id) REFERENCES public.auth_permission(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: auth_group_permissions auth_group_permissions_group_id_b120cbf9_fk_auth_group_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissions_group_id_b120cbf9_fk_auth_group_id FOREIGN KEY (group_id) REFERENCES public.auth_group(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: auth_permission auth_permission_content_type_id_2f476e4b_fk_django_co; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_permission
    ADD CONSTRAINT auth_permission_content_type_id_2f476e4b_fk_django_co FOREIGN KEY (content_type_id) REFERENCES public.django_content_type(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: authtoken_token authtoken_token_user_id_35299eff_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.authtoken_token
    ADD CONSTRAINT authtoken_token_user_id_35299eff_fk_user_account_id FOREIGN KEY (user_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: channel_channelfollow channel_channelfollow_account_id_ac9b576a_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelfollow
    ADD CONSTRAINT channel_channelfollow_account_id_ac9b576a_fk_user_account_id FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: channel_channelfollow channel_channelfollow_channel_id_691ecbfd_fk_channel_channel_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelfollow
    ADD CONSTRAINT channel_channelfollow_channel_id_691ecbfd_fk_channel_channel_id FOREIGN KEY (channel_id) REFERENCES public.channel_channel(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: channel_channelrequest_requesters channel_channelreque_account_id_aebbdec3_fk_user_acco; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest_requesters
    ADD CONSTRAINT channel_channelreque_account_id_aebbdec3_fk_user_acco FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: channel_channelrequest_requesters channel_channelreque_channelrequest_id_9120410a_fk_channel_c; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest_requesters
    ADD CONSTRAINT channel_channelreque_channelrequest_id_9120410a_fk_channel_c FOREIGN KEY (channelrequest_id) REFERENCES public.channel_channelrequest(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: channel_channelrequest channel_channelreque_decided_by_id_cf060f39_fk_user_acco; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest
    ADD CONSTRAINT channel_channelreque_decided_by_id_cf060f39_fk_user_acco FOREIGN KEY (decided_by_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: channel_channelrequest channel_channelreque_requested_by_id_c2d1925b_fk_user_acco; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.channel_channelrequest
    ADD CONSTRAINT channel_channelreque_requested_by_id_c2d1925b_fk_user_acco FOREIGN KEY (requested_by_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: django_admin_log django_admin_log_content_type_id_c4bce8eb_fk_django_co; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_admin_log
    ADD CONSTRAINT django_admin_log_content_type_id_c4bce8eb_fk_django_co FOREIGN KEY (content_type_id) REFERENCES public.django_content_type(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: django_admin_log django_admin_log_user_id_c564eba6_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_admin_log
    ADD CONSTRAINT django_admin_log_user_id_c564eba6_fk_user_account_id FOREIGN KEY (user_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: playlist_playlistentry playlist_playlistent_playlist_id_0491ade2_fk_playlist_; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.playlist_playlistentry
    ADD CONSTRAINT playlist_playlistent_playlist_id_0491ade2_fk_playlist_ FOREIGN KEY (playlist_id) REFERENCES public.playlist_playlist(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: procrastinate_events procrastinate_events_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_events
    ADD CONSTRAINT procrastinate_events_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.procrastinate_jobs(id) ON DELETE CASCADE;


--
-- Name: procrastinate_jobs procrastinate_jobs_worker_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_jobs
    ADD CONSTRAINT procrastinate_jobs_worker_id_fkey FOREIGN KEY (worker_id) REFERENCES public.procrastinate_workers(id) ON DELETE SET NULL;


--
-- Name: procrastinate_periodic_defers procrastinate_periodic_defers_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.procrastinate_periodic_defers
    ADD CONSTRAINT procrastinate_periodic_defers_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.procrastinate_jobs(id);


--
-- Name: user_account_groups user_account_groups_account_id_d594c05c_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_groups
    ADD CONSTRAINT user_account_groups_account_id_d594c05c_fk_user_account_id FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: user_account_groups user_account_groups_group_id_6b82accd_fk_auth_group_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_groups
    ADD CONSTRAINT user_account_groups_group_id_6b82accd_fk_auth_group_id FOREIGN KEY (group_id) REFERENCES public.auth_group(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: user_account_user_permissions user_account_user_pe_account_id_5d3b4744_fk_user_acco; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_user_permissions
    ADD CONSTRAINT user_account_user_pe_account_id_5d3b4744_fk_user_acco FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: user_account_user_permissions user_account_user_pe_permission_id_6799c095_fk_auth_perm; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_account_user_permissions
    ADD CONSTRAINT user_account_user_pe_permission_id_6799c095_fk_auth_perm FOREIGN KEY (permission_id) REFERENCES public.auth_permission(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: user_federatedidentity user_federatedidentity_account_id_7eb94174_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_federatedidentity
    ADD CONSTRAINT user_federatedidentity_account_id_7eb94174_fk_user_account_id FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: user_usersettings user_usersettings_account_id_c568a51e_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_usersettings
    ADD CONSTRAINT user_usersettings_account_id_c568a51e_fk_user_account_id FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: video_subtitlefragment video_subtitlefragment_video_id_5f452eb6_fk_video_video_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_subtitlefragment
    ADD CONSTRAINT video_subtitlefragment_video_id_5f452eb6_fk_video_video_id FOREIGN KEY (video_id) REFERENCES public.video_video(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: video_video video_video_channel_id_f53a78f8_fk_channel_channel_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_video
    ADD CONSTRAINT video_video_channel_id_f53a78f8_fk_channel_channel_id FOREIGN KEY (channel_id) REFERENCES public.channel_channel(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: video_videowatch video_videowatch_account_id_5e2e91aa_fk_user_account_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_videowatch
    ADD CONSTRAINT video_videowatch_account_id_5e2e91aa_fk_user_account_id FOREIGN KEY (account_id) REFERENCES public.user_account(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: video_videowatch video_videowatch_video_id_a7706565_fk_video_video_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.video_videowatch
    ADD CONSTRAINT video_videowatch_video_id_a7706565_fk_video_video_id FOREIGN KEY (video_id) REFERENCES public.video_video(id) DEFERRABLE INITIALLY DEFERRED;


--
-- PostgreSQL database dump complete
--

\unrestrict djangofixture
