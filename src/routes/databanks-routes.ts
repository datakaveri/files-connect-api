/**
 * Databanks Routes
 * Handles all operations related to databanks, including:
 * - Files (listing, downloading, metadata, previewing)
 * - Uploads (multipart uploads)
 * - Processing (creating processing jobs and updating status)
 * - Downloads (downloading databank as zip)
 */
import { Router, Request, Response } from "express";
import { Readable } from 'stream';
import { HeadObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createStorageService } from "../services/storage-service";
import { createFileService } from "../services";
import { createMultipartUploadService } from "../services";
import { createTemporaryAccessService } from "../services/temporary-access-service";
import { StorageServiceInterface } from "../services/storage-service";
import { FileService } from "../services/file-service";
import { MultipartUploadServiceInterface } from "../services/multipart-upload-service";
import { TemporaryAccessServiceInterface } from "../services/temporary-access-service";
import {
  createProcessingService,
  ProcessingServiceInterface,
  ProcessingJobType,
  AllProcessingJobResult,
} from "../services/processing-service";
import { env } from "../config/environment";
import { createLogger } from "../core/utils/logger";
import { ApiPaths, FileTypes } from "../config/constants";
import { 
  authenticate, 
  authorize,
  databankAccess,
  checkItemAccessWithDatabankAccess,
  checkIsOwner,
  checkDelegatedOwner,
  checkItemAccessOrDelegatedOwner,
  checkItemAccessWithDatabankAccessOrDelegatedOwner
} from "../middleware/auth";
import { validateBody, VALIDATED_BODY } from "../middleware/validation";
import { asyncHandler } from "../middleware/async-handler";
import { UserRole } from "../core/types/auth";
import { DelegationScope } from "../core/types/delegation";
import { FileType } from "../core/types/file";
import { buildResponse } from "../core/utils/route-utils";
import {
  ApplicationError,
  NotFoundError,
  ValidationError
} from "../core/errors/application-errors";
import {
  listObjectsSchema,
  getObjectSchema,
  filePreviewSchema,
  fileMetadataSchema,
  initiateUploadSchema,
  completeUploadSchema,
  createProcessingJobSchema,
  updateProcessingJobStatusSchema,
  deleteObjectSchema,
  abortMultipartUploadSchema,
} from "../core/validators/schemas";

// Create a logger for this module
const logger = createLogger('DatabanksRoutes');

// Create services
const s3Service: StorageServiceInterface = createStorageService();
const fileService: FileService = createFileService();
const multipartUploadService: MultipartUploadServiceInterface = createMultipartUploadService();
const processingService: ProcessingServiceInterface = createProcessingService();
const temporaryAccessService: TemporaryAccessServiceInterface = createTemporaryAccessService();

/**
 * Create a new Express router for all databank operations
 */
export const databanksRoutes = Router();

// No need to apply additional common middleware since we're adding middleware to each route

//=============================================================================
// FILE OPERATIONS (Files in Databanks)
//=============================================================================

/**
 * POST /databanks/:databankId/files
 * List files in a databank directory.
 * Delegated managers with only own-asset-management can list databanks the delegator owns,
 * so they can see what they uploaded; reading file contents still needs data-access.
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_FILES}`,
  authenticate,
  authorize(
    [UserRole.PROVIDER, UserRole.CONSUMER],
    [DelegationScope.DATA_ACCESS, DelegationScope.OWN_ASSET_MANAGEMENT],
  ),
  checkItemAccessOrDelegatedOwner,
  validateBody(listObjectsSchema),
  asyncHandler(async (req: Request, res: Response) => {
    // Get validated data from request
    const body = req[VALIDATED_BODY];
    const databankId = req.params.databankId;
    
    logger.info(`Listing files: prefix=${body.prefix}, databankId=${databankId}`);
    
    // Get the delimiter from the request or use the default
    // Get the recursive flag from the request
    const recursive = body.recursive === true;
    // If recursive is true, we don't use a delimiter to get all nested files
    const delimiter = recursive ? '' : (body.delimiter || '/');
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    // Ensure all parameters are valid strings or numbers
    const prefix = body.prefix || '';
    const maxKeys = body.maxKeys || 1000;
    
    // List objects using the S3 service
    const objects = await s3Service.listObjects(
      prefix,
      databankId,
      maxKeys,
      delimiter,
      recursive
    );
    
    // Process the objects and format the response following REST standards
    const response = buildResponse({
      files: objects.filter(obj => obj.isFile === true),
      directories: recursive ? [] : objects.filter(obj => obj.isFile === false)
    });
    
    // Send the response
    res.json(response);
  })
);

/**
 * POST /databanks/:databankId/files/download
 * Get/download a file from databank by key (key in request body)
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_FILES}/download`,
  authenticate,
  authorize(
    [UserRole.PROVIDER, UserRole.CONSUMER],
    [DelegationScope.DATA_ACCESS, DelegationScope.OWN_ASSET_MANAGEMENT],
  ),
  checkItemAccessWithDatabankAccessOrDelegatedOwner,
  validateBody(getObjectSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const { key, presigned } = req[VALIDATED_BODY];
    
    logger.info(`File download request: key=${key}, databankId=${databankId}, presigned=${presigned}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    // If presigned URL is requested, generate and return it
    if (presigned) {
      // Ensure key is a valid string
      if (!key) {
        throw new ValidationError('Key is required');
      }

      // Check if the file exists before generating presigned URL
      const fileDetails = await s3Service.getObjectDetails(key, databankId);
      if (!fileDetails) {
        logger.error('File not found', undefined, { key, databankId });
        throw new ApplicationError(
          `File '${key}' not found. Please check the key name once`,
          404,
          'RESOURCE_NOT_FOUND',
          { resource: 'File', id: key }
        );
      }

      const presignedUrl = await s3Service.createPresignedUrl(key, databankId);
      
      const response = buildResponse({
        presignedUrl,
        expiresAt: new Date(Date.now() + 300 * 1000).toISOString() // URL expires in 5 minutes
      });
      
      res.json(response);
      return;
    }
    
    // Otherwise, stream the file directly
    try {
      // Ensure key is a valid string
      if (!key) {
        throw new ValidationError('Key is required');
      }
      const object = await s3Service.getObject(key!, databankId);
      
      if (!object) {
        throw new NotFoundError(`File not found: ${key}`);
      }
      
      // Set appropriate headers for the file
      // Since object is a Readable stream, we need to set these manually
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${key.split('/').pop() || 'download'}"`
      });
      
      // Stream the file to the client
      if (object instanceof Readable) {
        object.pipe(res);
      } else {
        res.status(500).json({
          success: false,
          error: {
            message: 'Error streaming file content',
            code: 'STREAM_ERROR'
          }
        });
      }
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: {
            message: error.message,
            code: 'RESOURCE_NOT_FOUND'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);

/**
 * POST /databanks/:databankId/files/metadata
 * Get metadata for a file in the databank (key in request body)
 * NOTE: No authentication required for this endpoint
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_FILES}/metadata`,
  validateBody(fileMetadataSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const { key } = req[VALIDATED_BODY];
    
    logger.info(`File metadata request: key=${key}, databankId=${databankId}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Ensure key is a valid string
      if (!key) {
        throw new ValidationError('Key is required');
      }
      const metadata = await s3Service.getObjectDetails(key!, databankId);
      
      // Handle null metadata
      if (!metadata) {
        throw new NotFoundError(`File not found: ${key}`);
      }
      
      const response = buildResponse({
        key,
        size: metadata.size || 0,
        lastModified: metadata.lastModified || new Date().toISOString(),
        contentType: metadata.contentType || 'application/octet-stream',
        // Use optional chaining for etag and cast to appropriate type
        etag: (metadata as any).etag?.replace(/\"/g, '') // Remove quotes from ETag
      });
      
      res.json(response);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: {
            message: `File not found: ${key}`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);

/**
 * POST /databanks/:databankId/files/delete
 * Delete a file from the databank (key in request body)
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_FILES}/delete`,
  authenticate,
  authorize([UserRole.PROVIDER, UserRole.CONSUMER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkIsOwner,
  validateBody(deleteObjectSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const { key } = req[VALIDATED_BODY];
    
    logger.info(`File delete request: key=${key}, databankId=${databankId}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Ensure key is a valid string
      if (!key) {
        throw new ValidationError('Key is required');
      }
      
      // Delete the object from S3
      await s3Service.deleteObject(key, databankId);
      
      // Send success response
      const response = buildResponse({
        message: `File deleted successfully: ${key}`
      });
      
      res.json(response);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: {
            message: `File not found: ${key}`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);

/**
 * POST /databanks/:databankId/files/preview
 * Generate a preview for a file in the databank (key in request body)
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_FILES}/preview`,
  authenticate,
  authorize(
    [UserRole.PROVIDER, UserRole.CONSUMER],
    [DelegationScope.DATA_ACCESS, DelegationScope.OWN_ASSET_MANAGEMENT],
  ),
  checkItemAccessOrDelegatedOwner,
  validateBody(filePreviewSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const { key, fileType } = req[VALIDATED_BODY];
    
    // For backward compatibility with existing code
    const format = fileType;
    
    logger.info(`File preview request: key=${key}, databankId=${databankId}, format=${format}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Determine the file type from the key or the specified format
      // Provide default if detectFileType returns null
      const detectedType = key ? fileService.detectFileType(key) : null;
      const fileType = format || detectedType || FileTypes.JSON;
      
      if (!fileType) {
        throw new ValidationError('Unsupported file type or format not specified');
      }
      
      // Generate the preview
      // Generate preview with proper options object
      // Use non-null assertion for key since we've already validated it above
      const preview = await fileService.generatePreview({
        key: key!,
        databankId: databankId!,
        fileType: fileType as FileType,
        maxLines: 10
      });
      
      const response = buildResponse({
        content: preview.data,
        format: fileType,
        truncated: preview.metadata.truncated,
        firstNLines: preview.metadata.previewLines,
        totalLines: preview.metadata.totalLines
      });
      
      res.json(response);
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({
          success: false,
          error: {
            message: error.message,
            code: 'VALIDATION_ERROR'
          }
        });
      } else if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: {
            message: `File not found: ${key}`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);

//=============================================================================
// UPLOAD OPERATIONS (Uploads to Databanks)
//=============================================================================

/**
 * POST /databanks/:databankId/uploads
 * Initiate a multipart upload to a databank
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_UPLOADS}`,
  authenticate,
  authorize([UserRole.PROVIDER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkIsOwner,
  validateBody(initiateUploadSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const { key, numParts, contentType } = req[VALIDATED_BODY];
    
    logger.info(`Initiate upload request: key=${key}, databankId=${databankId}, numParts=${numParts}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Initiate the multipart upload
      // Ensure key is a valid string
      if (!key) {
        throw new ValidationError('Key is required');
      }
      
      const { uploadId, presignedUrls } = await multipartUploadService.initiateUpload(
        key!, 
        databankId, 
        numParts, 
        contentType || 'application/octet-stream' // Provide default content type if undefined
      );
      
      // Format the response with presigned URLs for each part
      const parts = presignedUrls.map((url, index) => ({
        partNumber: index + 1,
        presignedUrl: url
      }));
      
      const response = buildResponse({
        uploadId,
        key,
        parts
      });
      
      res.json(response);
    } catch (error) {
      // Handle validation errors specifically for file type validation
      if (error instanceof ValidationError && 
          (error.message.includes('File type not allowed') || 
           error.message.includes('Executable files'))) {
        logger.warn(`File type validation failed: ${error.message}`);
        return res.status(415).json({
          success: false,
          error: {
            message: error.message,
            code: 'UNSUPPORTED_MEDIA_TYPE'
          }
        });
      }
      throw error; // Let the global error handler catch it for other errors
    }
  })
);

/**
 * PUT /databanks/:databankId/uploads/:uploadId
 * Complete a multipart upload to a databank
 */
databanksRoutes.put(
  `/:databankId/${ApiPaths.DATABANK_UPLOADS}/:uploadId`,
  authenticate,
  authorize([UserRole.PROVIDER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkIsOwner,
  validateBody(completeUploadSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const uploadId = req.params.uploadId;
    const { key, parts } = req[VALIDATED_BODY];
    
    logger.info(`Complete upload request: key=${key}, uploadId=${uploadId}, databankId=${databankId}, parts=${parts.length}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Complete the multipart upload
      // Validate that key and uploadId are present
      if (!key) {
        throw new ValidationError('Key is required');
      }
      if (!uploadId) {
        throw new ValidationError('Upload ID is required');
      }
      
      // Normalize parts to ensure they use PascalCase property names expected by S3
      const normalizedParts = parts.map((part: { PartNumber?: number; partNumber?: number; ETag?: string; eTag?: string }) => ({
        PartNumber: part.PartNumber || part.partNumber,
        ETag: part.ETag || part.eTag
      }));
      
      // Complete the multipart upload using the correct interface
      const uploadKey = await s3Service.completeMultipartUpload(
        key!, 
        uploadId!, 
        databankId, 
        normalizedParts
      );
      
      const result = {
        message: "Upload completed successfully",
        key: uploadKey,
        location: `${env.BUCKET_NAME}/${uploadKey}`
      };
      const response = buildResponse({
        etag: result.key ? result.key.split('/').pop() : undefined, // Extract etag from key if available
        key: result.key,
        location: result.location
      });
      
      res.json(response);
    } catch (error) {
      throw error; // Let the global error handler catch it
    }
  })
);

databanksRoutes.put(
  `/:databankId/${ApiPaths.DATABANK_UPLOADS}`,
  authenticate,
  asyncHandler(async (_req: Request, res: Response) => {
    res.status(400).json({
      error: {
        message: 'Upload ID is required. Use PUT /databanks/:databankId/uploads/:uploadId',
        status: 400
      }
    });
  })
);

/**
 * POST /databanks/:databankId/uploads/:uploadId/cancel
 * Cancel a multipart upload
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_UPLOADS}/:uploadId/cancel`,
  authenticate,
  authorize([UserRole.PROVIDER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkIsOwner,
  validateBody(abortMultipartUploadSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId as string;
    const uploadId = req.params.uploadId as string;
    const { key } = req[VALIDATED_BODY];
    
    logger.debug('Canceling multipart upload', { key, uploadId, databankId });
    
    try {
      // Abort the multipart upload
      await s3Service.abortMultipartUpload(key, uploadId, databankId);
      
      logger.info('Multipart upload canceled successfully', { key, uploadId, databankId });
      
      // Return success response
      res.json(buildResponse({ 
        message: `Multipart upload canceled successfully`, 
        key,
        uploadId
      }));
    } catch (error) {
      logger.error('Error canceling multipart upload', error as Error, { key, uploadId, databankId });
      
      // Handle specific errors
      if (error instanceof NotFoundError) {
        throw new NotFoundError('Upload', uploadId);
      }
      
      // Re-throw other errors
      throw error;
    }
  })
);

//=============================================================================
// PROCESSING OPERATIONS (Process jobs for Databanks)
//=============================================================================

/**
 * POST /databanks/:databankId/process
 * Create a processing job for a databank and trigger Lambda function
 * This endpoint creates a job and immediately triggers the appropriate Lambda function
 * TODO: Add DB logic to store job in database instead of in-memory
 */
databanksRoutes.post(
  `/:databankId/${ApiPaths.DATABANK_PROCESS}`,
  authenticate,
  authorize([UserRole.PROVIDER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkDelegatedOwner,
  validateBody(createProcessingJobSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const { type, options } = req[VALIDATED_BODY];
    
    logger.info(`Create processing job request: type=${type}, databankId=${databankId}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Create the processing job
      // Validate the job type is provided
      if (!type) {
        throw new ValidationError('Job type is required');
      }
      
      const job = await processingService.createJob(type, databankId, options || undefined);

      if (job.type === ProcessingJobType.ALL && "zipJob" in job) {
        const allResult = job as AllProcessingJobResult;
        const response = buildResponse({
          type: "all",
          jobIds: {
            zip: allResult.zipJob.jobId,
            report: allResult.reportJob.jobId,
          },
          zip: {
            jobId: allResult.zipJob.jobId,
            status: allResult.zipJob.status,
            createdAt: allResult.zipJob.createdAt.toISOString(),
            progress: allResult.zipJob.progress,
          },
          report: {
            jobId: allResult.reportJob.jobId,
            status: allResult.reportJob.status,
            createdAt: allResult.reportJob.createdAt.toISOString(),
            progress: allResult.reportJob.progress,
          },
        });
        res.status(202).json(response);
      } else {
        const response = buildResponse({
          jobId: job.jobId,
          status: job.status,
          type: job.type,
          createdAt: job.createdAt.toISOString(),
          progress: job.progress,
        });
        res.status(202).json(response);
      }
    } catch (error) {
      throw error; // Let the global error handler catch it
    }
  })
);

/**
 * GET /databanks/:databankId/process/:jobId
 * Get the status of a processing job
 * Returns the current job status, progress, and result if completed
 */
databanksRoutes.get(
  `/:databankId/${ApiPaths.DATABANK_PROCESS}/:jobId`,
  authenticate,
  authorize([UserRole.PROVIDER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkDelegatedOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const jobId = req.params.jobId;
    
    logger.info(`Get job status request: jobId=${jobId}, databankId=${databankId}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    // Validate job ID parameter
    if (!jobId) {
      throw new ValidationError('Job ID is required');
    }
    
    try {
      const job = await processingService.getJob(jobId, databankId);
      
      const response = buildResponse({
        jobId: job.jobId,
        status: job.status,
        type: job.type,
        createdAt: job.createdAt.toISOString(),
        progress: job.progress,
        completedAt: job.completedAt?.toISOString(),
        error: job.error,
        result: job.result
      });
      
      res.json(response);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: {
            message: `Job not found: ${jobId}`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);

/**
 * PUT /databanks/:databankId/process/:jobId/status
 * Update the status of a processing job
 * This endpoint will be called from Lambda functions to update job status
 * TODO: Implement proper authentication for Lambda function callbacks
 */
databanksRoutes.put(
  `/:databankId/${ApiPaths.DATABANK_PROCESS}/:jobId/status`,
  authenticate,
  authorize([UserRole.PROVIDER], [DelegationScope.OWN_ASSET_MANAGEMENT]),
  checkDelegatedOwner,
  validateBody(updateProcessingJobStatusSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    const jobId = req.params.jobId;
    const { status, progress, error, result } = req[VALIDATED_BODY];
    
    logger.info(`Update job status request: jobId=${jobId}, databankId=${databankId}, status=${status}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Validate job ID parameter
      if (!jobId) {
        throw new ValidationError('Job ID is required');
      }
      
      // Update the job status
      const updatedJob = await processingService.updateJobStatus(
        jobId,
        databankId,
        status,
        progress || undefined,
        error || undefined,
        result || undefined
      );
      
      const response = buildResponse({
        jobId: updatedJob.jobId,
        status: updatedJob.status,
        type: updatedJob.type,
        createdAt: updatedJob.createdAt.toISOString(),
        progress: updatedJob.progress,
        completedAt: updatedJob.completedAt?.toISOString(),
        error: updatedJob.error
      });
      
      res.json(response);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: {
            message: `Job not found: ${jobId}`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);


//=============================================================================
// TEMPORARY ACCESS OPERATIONS
//=============================================================================

/**
 * GET /databanks/:databankId/query-access
 * Generate temporary credentials for accessing entire databank
 * Returns AWS STS temporary credentials with limited permissions to databank/*
 * Note: Duration is configured globally via STS_SESSION_DURATION_IN_SECONDS environment variable
 */
databanksRoutes.get(
  `/:databankId/query-access`,
  authenticate,
  authorize([UserRole.PROVIDER, UserRole.CONSUMER], [DelegationScope.DATA_ACCESS]),
  checkItemAccessWithDatabankAccess, // Check if user has access to the databank
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    
    logger.info(`Temporary access request: databankId=${databankId}`);
    
    // Validate the databankId parameter
    if (!databankId) {
      throw new ValidationError('Databank ID is required');
    }
    
    try {
      // Get user ID from locals
      const userId = res.locals.userId as string;
      
      // Generate temporary credentials for entire databank
      const credentials = await temporaryAccessService.generateTemporaryCredentials({
        databankId,
        userId,
      });
      
      const response = buildResponse({
        credentials: {
          accessKeyId: credentials.accessKeyId,
          secretAccessKey: credentials.secretAccessKey,
          sessionToken: credentials.sessionToken,
          expiration: credentials.expiration,
        },
        s3Config: {
          region: credentials.region,
          bucket: credentials.bucket,
          databankId: credentials.databankId,
        },
        expiresAt: credentials.expiration,
      });
      
      logger.info(`Successfully generated temporary credentials for databankId=${databankId}`);
      
      res.json(response);
    } catch (error) {
      logger.error('Error generating temporary credentials', error as Error, {
        databankId,
      });
      
      if (error instanceof ValidationError) {
        res.status(400).json({
          success: false,
          error: {
            message: error.message,
            code: 'VALIDATION_ERROR'
          }
        });
      } else {
        throw error; // Let the global error handler catch it
      }
    }
  })
);

//=============================================================================
// DATABANK DOWNLOAD OPERATIONS
//=============================================================================

/**
 * GET /databanks/:databankId/download
 * Get a download URL for a databank zip file
 */
databanksRoutes.get(
  `/:databankId/${ApiPaths.DATABANK_DOWNLOAD}`,
  authenticate,
  authorize(
    [UserRole.PROVIDER, UserRole.CONSUMER],
    [DelegationScope.DATA_ACCESS, DelegationScope.OWN_ASSET_MANAGEMENT],
  ),
  checkItemAccessWithDatabankAccessOrDelegatedOwner,
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    
    logger.info(`Download request received for databankId: ${databankId}`);
    
    // Construct the ZIP file key
    const zipKey = `zips/${databankId}.zip`;
    
    // Check if the zip file exists
    try {
      const storageClient = s3Service.getS3Client() as any;

      if (storageClient && typeof storageClient.send === 'function') {
        // AWS SDK client (used for S3/MinIO with S3 compatibility)
        await storageClient.send(new HeadObjectCommand({
          Bucket: env.BUCKET_NAME,
          Key: zipKey
        }));
      } else if (storageClient && typeof storageClient.statObject === 'function') {
        // MinIO client
        await storageClient.statObject(env.BUCKET_NAME, zipKey);
      } else {
        logger.warn('Unable to determine storage client type while checking zip existence', { zipKey });
      }

      const presignedUrl = await s3Service.createAssetPresignedUrl(zipKey, 300);

      logger.info(`Successfully generated download URL for key: ${zipKey}`);

      const response = buildResponse({
        downloadUrl: presignedUrl,
        expiresAt: new Date(Date.now() + 300 * 1000).toISOString() // URL expires in 5 minutes
      });

      res.json(response);
    } catch (error) {
      const err = error as any;
      const errorMessage = err instanceof Error ? err.message : String(err);
      const statusCode = err?.$metadata?.httpStatusCode || err?.statusCode;
      const errorCode = err?.code || err?.name;
      const isNotFoundError =
        statusCode === 404 ||
        errorCode === 'NotFound' ||
        errorCode === 'NoSuchKey' ||
        errorCode === 'NotFoundError';

      if (isNotFoundError) {
        logger.warn(`Zip file not found: ${zipKey}, error: ${errorMessage}`);

        res.status(404).json({ 
          success: false,
          error: {
            message: `Zip file for databank ${databankId} not found`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });

        return;
      }

      logger.error(
        `Failed to generate download URL for zip: ${zipKey}`,
        err instanceof Error ? err : undefined,
        { databankId, zipKey, errorCode, statusCode }
      );

      res.status(500).json({
        success: false,
        error: {
          message: 'Failed to generate download link. Please try again later.',
          code: 'DOWNLOAD_LINK_ERROR'
        }
      });
    }
  })
);

/**
 * GET /databanks/:databankId/report/download
 * Get a download URL for a report PDF
 */
databanksRoutes.get(
  `/:databankId/report/download`,
  asyncHandler(async (req: Request, res: Response) => {
    const databankId = req.params.databankId;
    
    logger.info(`Report PDF download request received for databankId: ${databankId}`);
    
    // Construct the report PDF location in the main bucket.
    // Reports are uploaded by the readiness worker to:
    //   {BUCKET_NAME}/reports/{databankId}/data_readiness_report.pdf
    const reportsBucket = env.BUCKET_NAME;
    const pdfKey = `reports/${databankId}/data_readiness_report.pdf`;
    
    // Check if the PDF file exists and generate presigned URL
    try {
      const storageClient = s3Service.getS3Client() as any;

      // Existence check: AWS SDK client uses .send(), MinIO client uses .statObject()
      if (storageClient && typeof storageClient.send === 'function') {
        try {
          await storageClient.send(new HeadObjectCommand({
            Bucket: reportsBucket,
            Key: pdfKey
          }));
        } catch (error) {
          const err = error as any;
          const statusCode = err?.$metadata?.httpStatusCode || err?.statusCode;
          const errorCode = err?.code || err?.name;
          const isNotFound = statusCode === 404 ||
                            errorCode === 'NotFound' ||
                            errorCode === 'NoSuchKey' ||
                            errorCode === 'NotFoundError';
          if (isNotFound) {
            throw new NotFoundError('Readiness PDF', pdfKey);
          }
          throw error;
        }
      } else if (storageClient && typeof storageClient.statObject === 'function') {
        try {
          await storageClient.statObject(reportsBucket, pdfKey);
        } catch (error) {
          const err = error as any;
          const errorCode = err?.code || err?.name;
          const isNotFound = errorCode === 'NotFound' || errorCode === 'NoSuchKey';
          if (isNotFound) {
            throw new NotFoundError('Readiness PDF', pdfKey);
          }
          throw error;
        }
      } else {
        logger.warn('Unable to determine storage client type while checking report PDF existence', { pdfKey });
      }

      // Generate presigned URL: AWS SDK uses getSignedUrl, MinIO uses presignedGetObject
      let presignedUrl: string;
      if (storageClient && typeof storageClient.send === 'function') {
        const command = new GetObjectCommand({
          Bucket: reportsBucket,
          Key: pdfKey
        });
        presignedUrl = await getSignedUrl(storageClient, command, { expiresIn: 300 });
      } else if (storageClient && typeof storageClient.presignedGetObject === 'function') {
        presignedUrl = await storageClient.presignedGetObject(reportsBucket, pdfKey, 300);
      } else {
        throw new Error('Storage client does not support presigned URL generation');
      }

      logger.info(`Successfully generated download URL for report PDF: ${pdfKey}`);

      const response = buildResponse({
        downloadUrl: presignedUrl,
        expiresAt: new Date(Date.now() + 300 * 1000).toISOString() // URL expires in 5 minutes
      });

      res.json(response);
    } catch (error) {
      const err = error as any;
      const errorMessage = err instanceof Error ? err.message : String(err);
      const statusCode = err?.$metadata?.httpStatusCode || err?.statusCode;
      const errorCode = err?.code || err?.name;
      const isNotFoundError =
        err instanceof NotFoundError ||
        statusCode === 404 ||
        errorCode === 'NotFound' ||
        errorCode === 'NoSuchKey' ||
        errorCode === 'NotFoundError';

      if (isNotFoundError) {
        logger.warn(`Report PDF not found: ${pdfKey}, error: ${errorMessage}`);

        res.status(404).json({ 
          success: false,
          error: {
            message: `Report PDF for databank ${databankId} not found. Please ensure a report has been generated.`,
            code: 'RESOURCE_NOT_FOUND'
          }
        });

        return;
      }

      logger.error(
        `Failed to generate download URL for report PDF: ${pdfKey}`,
        err instanceof Error ? err : undefined,
        { databankId, pdfKey, errorCode, statusCode }
      );

      res.status(500).json({
        success: false,
        error: {
          message: 'Failed to generate download link. Please try again later.',
          code: 'DOWNLOAD_LINK_ERROR'
        }
      });
    }
  })
);

/**
 * Creates a new databanks routes instance
 * @returns Databanks routes instance
 */
export function createDatabanksRoutes() {
  return databanksRoutes;
}
