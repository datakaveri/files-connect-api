pipeline {
  environment {
    imageRegistry = 'ghcr.io'
    imageRepositoryApi = 'datakaveri/files-connect-api'
    imageRepositoryReport = 'datakaveri/files-connect-api-report-worker'
    imageRepositoryZip = 'datakaveri/files-connect-api-zip-worker'
    registryUri = "https://${imageRegistry}"
    registryCredential = 'datakaveri-ghcr'
    GIT_HASH = GIT_COMMIT.take(7)
  }

  agent {
    node {
      label 'slave1'
    }
  }

  stages {

    stage('Conditional Execution') {
      when {
        allOf {
          anyOf {
            changeset "infra/**"
            changeset "workers/**"
            changeset "src/**"
            changeset "package.json"
            changeset "pnpm-lock.yaml"
            changeset ".env.example"
            triggeredBy cause: 'UserIdCause'
          }
          expression {
            return env.BRANCH_NAME == 'dev' || env.BRANCH_NAME.startsWith('PR-') || env.BRANCH_NAME.startsWith('stable/');
          }
        }
      }

      stages {

        stage('Trivy Code Scan (Dependencies)') {
          steps {
            script {
              sh '''
                trivy fs --scanners vuln,secret,misconfig --output trivy-fs-report.txt .
              '''
            }
          }
        }

        stage('Detect changed components') {
          steps {
            script {
              def manualTrigger = currentBuild.getBuildCauses('hudson.model.Cause$UserIdCause').size() > 0
              def isPR = env.CHANGE_ID != null

              if (isPR || manualTrigger) {
                env.CONFIG_CHANGED = 'false'
                env.MIGRATION_CHANGED = 'false'
                env.API_CHANGED = 'true'
                env.REPORT_CHANGED = 'true'
                env.ZIP_CHANGED = 'true'
              } else {
                def baseCommit = env.GIT_PREVIOUS_SUCCESSFUL_COMMIT
                if (!baseCommit) {
                  baseCommit = sh(script: 'git rev-list --max-parents=0 HEAD | tail -1', returnStdout: true).trim()
                }

                def changedFiles = sh(
                  script: "git diff --name-only ${baseCommit} HEAD",
                  returnStdout: true
                ).trim().split('\n') as List

                env.CONFIG_CHANGED = changedFiles.contains('.env.example') ? 'true' : 'false'
                // No DB migration mechanism exists in this repo (no db/migration
                // dir, no Prisma/Knex/TypeORM) — always false. Kept as an env
                // var for interface parity with the other API server Jenkinsfiles.
                env.MIGRATION_CHANGED = 'false'

                env.API_CHANGED = changedFiles.any {
                  it.startsWith('infra/') || it.startsWith('src/') || it == 'package.json' || it == 'pnpm-lock.yaml' || it == '.env.example'
                } ? 'true' : 'false'
                env.REPORT_CHANGED = changedFiles.any { it.startsWith('workers/report-worker/') } ? 'true' : 'false'
                env.ZIP_CHANGED = changedFiles.any { it.startsWith('workers/zip-worker/') } ? 'true' : 'false'
              }

              echo "Component changes - api=${env.API_CHANGED}, report=${env.REPORT_CHANGED}, zip=${env.ZIP_CHANGED}, config=${env.CONFIG_CHANGED}"
            }
          }
        }

        stage('Building images') {
          steps{
            script {
              echo 'Pulled - ' + env.GIT_BRANCH

              if (env.API_CHANGED == 'true') {
                apiImage = docker.build("${imageRegistry}/${imageRepositoryApi}", "-f ./infra/Dockerfile .")
              }
              if (env.REPORT_CHANGED == 'true') {
                reportImage = docker.build("${imageRegistry}/${imageRepositoryReport}", "-f ./workers/report-worker/Dockerfile.worker ./workers/report-worker")
              }
              if (env.ZIP_CHANGED == 'true') {
                zipImage = docker.build("${imageRegistry}/${imageRepositoryZip}", "-f ./workers/zip-worker/Dockerfile ./workers/zip-worker")
              }
            }
          }
        }

        stage('Trivy Scan and Report') {
          steps {
            script {
              try {
                if (env.API_CHANGED == 'true') {
                  sh """trivy image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed ${apiImage.imageName()}"""
                  sh "trivy image --output trivy-api.txt ${apiImage.imageName()}"
                }
                if (env.REPORT_CHANGED == 'true') {
                  sh """trivy image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed ${reportImage.imageName()}"""
                  sh "trivy image --output trivy-report.txt ${reportImage.imageName()}"
                }
                if (env.ZIP_CHANGED == 'true') {
                  sh """trivy image --exit-code 1 --severity HIGH,CRITICAL --ignore-unfixed ${zipImage.imageName()}"""
                  sh "trivy image --output trivy-zip.txt ${zipImage.imageName()}"
                }
              } catch (Exception e) {
                echo "Trivy scan failed due to high or critical vulnerabilities."
                throw e
              }
            }
          }
          post {
            always {
              archiveArtifacts artifacts: 'trivy-*.txt', allowEmptyArchive: true
              publishHTML(target: [
                allowMissing: true,
                keepAll: true,
                reportDir: '.',
                reportFiles: 'trivy-fs-report.txt, trivy-api.txt, trivy-report.txt, trivy-zip.txt',
                reportName: 'Trivy Reports'
              ])
            }
          }
        }

        stage('Push Images') {
          steps {
            script {
              def tagSuffix = ''
              if (env.CONFIG_CHANGED == 'true') {
                tagSuffix += '-C'
              }
              if (env.MIGRATION_CHANGED == 'true') {
                tagSuffix += '-M'
              }
              env.IMAGE_TAG = "${env.BRANCH_NAME.replace('/', '-')}-${env.GIT_HASH}${tagSuffix}"
              docker.withRegistry(registryUri, registryCredential) {
                if (env.API_CHANGED == 'true') {
                  apiImage.push(env.IMAGE_TAG)
                }
                if (env.REPORT_CHANGED == 'true') {
                  reportImage.push(env.IMAGE_TAG)
                }
                if (env.ZIP_CHANGED == 'true') {
                  zipImage.push(env.IMAGE_TAG)
                }
              }
            }
          }
        }

        stage('Continuous Deployment') {
          when {
            expression {
              return env.BRANCH_NAME == 'dev'
            }
          }

          stages {

            stage('EKS Helm deployment') {
              steps {
                script {
                  def helmSetFlags = ''
                  if (env.API_CHANGED == 'true') {
                    helmSetFlags += " --set image.registry=${imageRegistry} --set image.repository=${imageRepositoryApi} --set image.tag=${env.IMAGE_TAG}"
                  }
                  if (env.REPORT_CHANGED == 'true') {
                    helmSetFlags += " --set workers.report-worker.image.registry=${imageRegistry} --set workers.report-worker.image.repository=${imageRepositoryReport} --set workers.report-worker.image.tag=${env.IMAGE_TAG}"
                  }
                  if (env.ZIP_CHANGED == 'true') {
                    helmSetFlags += " --set workers.zip-worker.image.registry=${imageRegistry} --set workers.zip-worker.image.repository=${imageRepositoryZip} --set workers.zip-worker.image.tag=${env.IMAGE_TAG}"
                  }
                  sh "ssh ubuntu@dev-eks 'cd v2-deployments/iudx/iudx-installer/K8s-deployment/Charts/file-connect-api && helm upgrade files-connect-api . -n files-connect-api --rollback-on-failure --timeout 5m --reuse-values${helmSetFlags}'"
                }
              }
              post{
                failure{
                  error "Failed to deploy image to EKS via Helm"
                }
              }
            }

          }
        }

      }
    }

  }

  post{
    failure{
      script{
        if (env.BRANCH_NAME == 'dev' || env.BRANCH_NAME.startsWith('stable/'))
        emailext recipientProviders: [buildUser(), developers()],
        to: '$AAA_RECIPIENTS, $DEFAULT_RECIPIENTS',
        subject: '$PROJECT_NAME - Build # $BUILD_NUMBER - $BUILD_STATUS!',
        body: '''$PROJECT_NAME - Build # $BUILD_NUMBER - $BUILD_STATUS:
Check console output at $BUILD_URL to view the results.'''
      }
    }
  }
}
